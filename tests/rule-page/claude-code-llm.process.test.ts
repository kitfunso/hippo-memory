// The model adapter over the user's own `claude -p`, against a fake `claude` that is alone on PATH.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmReply } from '../../src/base/ports/llm.js';
import { claudeCodeLlm } from '../../src/infra/claude-code-llm.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { waitFor } from '../_helpers/wait-for.js';

const FAKE = resolve('tests/fixtures/fake-claude-print.mjs');
const SYSTEMS = [
  'You read carefully and miss nothing. Answer with JSON only.',
  'You are a careful editor. Answer with JSON only.',
];
const PROMPT = 'zebraword "quoted" %PATH% & more\nsecond line é 漢';
const KEY = `sk-ant-api03-${'Ab1'.repeat(32)}`;

let dir: string;
let record: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'hippo-claude-llm-')));
  record = join(dir, 'record.jsonl');
  const bin = join(dir, 'bin with space');
  mkdirSync(bin);
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'claude.cmd'), `@"${process.execPath}" "${FAKE}" %*\r\n`);
  } else {
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
    chmodSync(join(bin, 'claude'), 0o755);
  }
  // The real PATH is left out, so no real `claude` can start.
  const system = process.platform === 'win32' ? join(process.env.SystemRoot ?? '', 'System32') : '/usr/bin:/bin';
  vi.stubEnv('PATH', `${bin}${delimiter}${system}`);
  vi.stubEnv('FAKE_CLAUDE_RECORD', record);
});

afterEach(() => {
  vi.unstubAllEnvs();
  removeDir(dir);
});

interface Answer {
  stdout?: string;
  stderr?: string;
  exit?: number;
  hang?: boolean;
  readStdin?: boolean;
}

interface ResultFields {
  is_error?: boolean;
  result?: string;
  stop_reason?: string;
  usage?: Record<string, number>;
}

const result = (over: ResultFields): string =>
  JSON.stringify({ type: 'result', is_error: false, result: 'hi', ...over });

function answerWith(answer: Answer): void {
  vi.stubEnv('FAKE_CLAUDE_ANSWER', JSON.stringify(answer));
}

interface Send {
  prompt?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  system?: string;
}

function send({ prompt = PROMPT, signal, timeoutMs, system = SYSTEMS[0]! }: Send = {}): Promise<LlmReply> {
  return claudeCodeLlm({ system, cwd: dir, timeoutMs }).send({ prompt, signal, maxTokens: 100 });
}

const started = (): { pid: number; childPid: number } => JSON.parse(readFileSync(record, 'utf8').trim());

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function expectTreeGone(): Promise<void> {
  const { pid, childPid } = started();
  expect(childPid).toBeGreaterThan(0);
  await waitFor(() => !alive(pid) && !alive(childPid), { timeoutMs: 3000, what: 'the fake and its child gone' });
}

describe('claudeCodeLlm', () => {
  it.each(SYSTEMS)('starts claude with the pinned flags, the two variables, stdin and cwd (%s)', async (system) => {
    answerWith({ stdout: result({}) });
    await send({ system });
    expect(started()).toMatchObject({
      argv: [
        '-p',
        '--model',
        'sonnet',
        '--effort',
        'high',
        '--output-format',
        'json',
        '--tools',
        '',
        '--no-session-persistence',
        '--system-prompt',
        system,
        '--setting-sources',
        'user',
        '--settings',
        '{"disableAllHooks":true}',
        '--strict-mcp-config',
        '--disable-slash-commands',
        '--permission-mode',
        'default',
      ],
      env: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
      stdin: PROMPT,
      cwd: dir,
    });
  });

  const usage = { input_tokens: 5, cache_creation_input_tokens: 7, cache_read_input_tokens: 11, output_tokens: 3 };
  const events = [{ type: 'system' }, { type: 'assistant', result: 'not this' }];
  const big = 'x'.repeat(200 * 1024);
  const aup = 'API Error: see https://www.anthropic.com/legal/aup';
  const request = (message: string) => ({ ok: false, failure: { kind: 'request', message } });
  const refused = { ok: false, failure: { kind: 'empty' } };
  const unknown = (exit: number, stderr: string) =>
    request(`claude gave no answer that hippo knows (exit code ${exit}): ${stderr}`);

  it.each<[string, Answer, object]>([
    ['good', { stdout: result({ usage }) }, { ok: true, text: 'hi', usage: { inputTokens: 23, outputTokens: 3 } }],
    ['good with exit 1', { stdout: result({}), exit: 1 }, { ok: true, text: 'hi' }],
    ['good of 200 KB', { stdout: result({ result: big }) }, { ok: true, text: big }],
    ['is_error', { stdout: result({ is_error: true, result: 'usage limit' }) }, request('usage limit')],
    [
      'is_error with a key, cut at 300',
      { stdout: result({ is_error: true, result: `${KEY} ${'y'.repeat(400)}` }) },
      request(`[REDACTED] ${'y'.repeat(289)}`),
    ],
    ['refusal by stop_reason', { stdout: result({ is_error: true, stop_reason: 'refusal' }) }, refused],
    ['refusal by policy link', { stdout: result({ is_error: true, result: aup }), exit: 1 }, refused],
    ['stderr only', { stderr: `no login ${KEY}`, exit: 1 }, unknown(1, 'no login [REDACTED]')],
    ['long stderr', { stderr: 'e'.repeat(900), exit: 2 }, unknown(2, 'e'.repeat(300))],
    ['plain text', { stdout: 'hi' }, unknown(0, '')],
    [
      'a verbose list',
      { stdout: JSON.stringify([...events, JSON.parse(result({ usage }))]) },
      { ok: true, text: 'hi', usage: { inputTokens: 23, outputTokens: 3 } },
    ],
    ['a list with no result', { stdout: JSON.stringify(events) }, unknown(0, '')],
    ['another JSON type', { stdout: JSON.stringify({ type: 'system', result: 'hi' }) }, unknown(0, '')],
    ['no result text', { stdout: JSON.stringify({ type: 'result', is_error: false }) }, unknown(0, '')],
    [
      'blank result',
      { stdout: result({ result: ' ' }) },
      { ok: false, failure: { kind: 'unreadable', message: 'claude answered with no text' } },
    ],
    ['over the size cap', { stdout: 'x'.repeat(1024 * 1024 + 1) }, request('the answer of claude is too large')],
  ])('maps the answer: %s', async (_name, answer, expected) => {
    answerWith(answer);
    expect(await send()).toEqual(expected);
  });

  it('keeps the answer when claude exits without reading stdin', async () => {
    answerWith({ stdout: result({}), readStdin: false });
    expect(await send({ prompt: 'p'.repeat(4 * 1024 * 1024) })).toEqual({ ok: true, text: 'hi' });
  });

  it('kills the whole tree at the time limit', async () => {
    answerWith({ hang: true });
    expect(await send({ timeoutMs: 3000 })).toEqual({
      ok: false,
      failure: { kind: 'unreadable', message: 'no answer in 7 minutes' },
    });
    await expectTreeGone();
  });

  it('kills the whole tree on abort', async () => {
    answerWith({ hang: true });
    const stop = new AbortController();
    const reply = send({ signal: stop.signal, timeoutMs: 4000 });
    await waitFor(() => existsSync(record), { timeoutMs: 3000, what: 'the fake started' });
    stop.abort();
    expect(await reply).toEqual(request('the call was stopped'));
    await expectTreeGone();
  });

  it('starts nothing when the signal is already aborted', async () => {
    expect(await send({ signal: AbortSignal.abort() })).toEqual(request('the call was stopped'));
    expect(existsSync(record)).toBe(false);
  });

  it.each([
    ['claude is not on PATH', SYSTEMS[0]!, true, 'claude was not found: install Claude Code'],
    ['cmd.exe cannot carry the system text', 'a\nb', false, /CR or LF/],
  ])('gives a failure, not a throw, when %s', async (_name, system, noPath, message) => {
    if (noPath) vi.stubEnv('PATH', dir);
    else if (process.platform !== 'win32') return;
    const reply = await send({ system });
    expect(reply).toMatchObject({ ok: false, failure: { kind: 'request' } });
    expect(reply.ok || reply.failure.kind !== 'request' ? '' : reply.failure.message).toMatch(message);
  });
});
