// With `smallModel.sortPairs` on, the end of a chat asks how the rules typed in it stand to older ones, after the
// chat is saved: by the key or endpoint that is set, else by the person's own Claude plan. A fake `claude` answers.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sortNewRules } from '../../src/api/sleep/sort-pairs.js';
import type { Llm } from '../../src/base/ports/llm.js';
import type { JsonValue } from '../../src/base/util/json.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { fakeClaudeAnswers, fakeClaudeOnPath, noClaudeOnPath, type FakeAnswer } from '../_helpers/fake-claude.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { runCliAs, runCliOut } from '../_helpers/run-cli-as.js';
import { waitFor } from '../_helpers/wait-for.js';

const BASE = { embeddings: { enabled: false }, extraction: { enabled: false }, autoShareOnSleep: false };
const ON = { ...BASE, smallModel: { sortPairs: true } };
const A = 'Always deploy the billing service from the `main` branch';
const B = 'Always deploy the billing service from the `release` branch';
const TEN_REPLACED = Array.from({ length: 10 }, (_, i) => `${i + 1}: REPLACED`).join('\n');
const original = process.cwd();
let dir: string;
let project: string;
let root: string;
let home: string;
let record: string;
let withClaude: string;
let logFile: string;

const status = (fields: JsonValue, exit = 0): FakeAnswer => ({ stdout: JSON.stringify(fields), exit });
const PLAN = status({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' });
const says = (result: string): string => JSON.stringify({ type: 'result', is_error: false, result });
const claude = (answer: FakeAnswer = {}): void =>
  fakeClaudeAnswers(dir, { stdout: says(TEN_REPLACED), auth: PLAN, ...answer });

interface Start {
  readonly argv: readonly string[];
  readonly stdin: string;
  readonly cwd: string;
}
const starts = (): Start[] =>
  existsSync(record)
    ? readFileSync(record, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    : [];
const questions = (): Start[] => starts().filter((start) => start.argv[0] === '-p');
const saved = (store = root): string[] => loadAllEntries(store, 'default').map((row) => row.content);
const logText = (): string => readFileSync(logFile, 'utf8');
const setConfig = (store: string, config: JsonValue): void =>
  writeFileSync(join(store, 'config.json'), JSON.stringify(config));
const chatStart = (): Promise<string> => runCliOut(['context', '--pinned-only', '--format', 'additional-context']);

beforeEach(() => {
  dir = makeRoot('rule-pairs-end', { init: false });
  ({ base: project, root } = makeStore('rule-pairs-store', { config: ON }));
  home = makeRoot('rule-pairs-home');
  logFile = join(dir, 'end.log');
  for (const name of ['ANTHROPIC_API_KEY', 'HIPPO_LLM_BASE_URL', 'HIPPO_LLM_MODEL', 'HIPPO_LLM_API_KEY']) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv('HIPPO_HOME', home);
  vi.stubEnv('HIPPO_TENANT', 'default');
  record = fakeClaudeOnPath(dir);
  withClaude = process.env.PATH!;
  claude();
  process.chdir(project);
});

afterEach(() => {
  process.chdir(original);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

let chats = 0;
/** One whole chat in which the person types `text` last, and its end as the hook's worker runs it. */
async function chat(text: string, ...extra: string[]): Promise<void> {
  const id = `chat-${++chats}`;
  const file = join(dir, `${id}.jsonl`);
  const timestamp = new Date().toISOString();
  const turns = [
    ['user', 'Please add the retry.'],
    ['assistant', 'Added the retry and its test.'],
    ['user', `${text}.`],
  ].map(([role, content]) => JSON.stringify({ type: role, timestamp, message: { role, content } }));
  writeFileSync(file, `${turns.join('\n')}\n`);
  const args = ['--transcript', file, '--session-id', id, '--log-file', logFile, ...extra];
  const { status: code } = await runCliAs(['__session-end-worker', ...args]);
  expect(code).toBe(0);
}

async function expectStart(shown: readonly string[], hidden: readonly string[] = []): Promise<void> {
  const block = await chatStart();
  for (const text of shown) expect(block).toContain(text);
  for (const text of hidden) expect(block).not.toContain(text);
}

describe('a rule that the person changes in a chat', () => {
  it('has replaced the old one when the next chat starts, asked by the Claude plan with no key set', async () => {
    await chat(A);
    expect(starts()).toEqual([]);

    await chat(B);

    await expectStart([B], [A]);
    expect(starts().map((start) => start.argv.at(-1))).toEqual(['--json', 'default']);
    expect(questions()[0]!.stdin).toContain(`Note 1: ${A}\nNote 2: ${B}`);
    expect(questions()[0]!.cwd).not.toContain(project);
    expect(logText()).toContain('Sorted pairs: 1 replaced, 0 clash, 0 same (hippo conflicts)');
  });

  it('is asked about by the key that is set, which comes before the plan', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      asked.push(String(init.body));
      const reply = { content: [{ type: 'text', text: TEN_REPLACED }], usage: { input_tokens: 9, output_tokens: 4 } };
      return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    await chat(A);
    await chat(B);
    await expectStart([B], [A]);
    expect(asked).toHaveLength(1);
    expect(starts()).toEqual([]);
  });

  it('is sorted in the home store for a folder with no store of its own', async () => {
    setConfig(home, ON);
    const bare = join(dir, 'bare');
    // A project, as hippo pins no rule for a folder that is none.
    mkdirSync(join(bare, '.git'), { recursive: true });
    process.chdir(bare);
    await chat(A);
    await chat(B);
    expect(saved(home)).toEqual(expect.arrayContaining([A, B]));
    await expectStart([B], [A]);
  });

  it('is sorted at the end of a reply too, and never by the save of a reply', async () => {
    await chat(A);
    await chat(B, '--close', 'notes');
    expect(starts()).toEqual([]);
    await chat('Thanks, that is all', '--close', 'turn');
    expect(questions()).toHaveLength(1);
    await expectStart([B], [A]);
  });

  it('is sorted at the end of a Codex chat', async () => {
    const codexHome = join(dir, '.codex');
    mkdirSync(join(codexHome, 'sessions'), { recursive: true });
    const message = (role: string, type: string, text: string): JsonValue => ({
      type: 'response_item',
      payload: { type: 'message', role, content: [{ type, text }] },
    });
    for (const [id, rule] of [
      ['s1', A],
      ['s2', B],
    ]) {
      const lines = [
        { type: 'session_meta', payload: { id, cwd: process.cwd() } },
        message('user', 'input_text', 'Please add the retry.'),
        message('assistant', 'output_text', 'Added the retry and its test.'),
        message('user', 'input_text', `${rule}.`),
      ].map((line) => `${JSON.stringify(line)}\n`);
      writeFileSync(join(codexHome, 'sessions', `rollout-${id}.jsonl`), lines.join(''));
      writeFileSync(join(codexHome, 'history.jsonl'), `${JSON.stringify({ session_id: id })}\n`);
      await runCliOut(['__codex-session-end-worker', '--codex-home', codexHome, '--log-file', logFile]);
    }
    expect(questions()).toHaveLength(1);
    await expectStart([B], [A]);
  });
});

describe('the chat message that said a rule as a correction', () => {
  const OLD = 'always deploy the billing service from the `main` branch, because the release job reads it';
  const NEW = 'always deploy the billing service from the `release` branch, because `main` is not tested';
  const SQUASH = 'Always squash the commits before a merge';
  const prompt = (text: string): Promise<string> => {
    const input = JSON.stringify({ session_id: 'next', hook_event_name: 'UserPromptSubmit', prompt: text });
    return runCliOut(['context', '--pinned-only', '--format', 'additional-context'], { input });
  };

  it('leaves with the rule when a later correction replaces it', async () => {
    const ask = 'do we always deploy the billing service from the main branch';
    await chat(`No: ${OLD}`);
    expect(saved()).toEqual(expect.arrayContaining([OLD, `No: ${OLD}.`]));
    expect(await prompt(ask)).toContain(`No: ${OLD}`);

    await chat(`No: ${NEW}`);

    expect(await prompt(ask)).toContain(NEW);
    expect(await prompt(ask)).not.toContain(OLD);
    expect(await runCliOut(['context', 'billing service main branch'])).not.toContain(OLD);
    expect(await runCliOut(['recall', 'deploy the billing service from main'])).toContain(OLD);
  });

  it('takes no other rule with it that it also held', async () => {
    claude({ stdout: says('1: BOTH') });
    await chat(`No: ${OLD}.\n\n${SQUASH}`);
    expect(saved()).toEqual(expect.arrayContaining([OLD, SQUASH]));
    claude({ stdout: says('1: REPLACED\n2: BOTH') });
    await chat(`No: ${NEW}`);
    expect(questions().at(-1)!.stdin).toContain(`Pair 1\nNote 1: ${OLD}\n`);
    const block = await prompt('do we squash the commits before a merge');
    expect(block).toContain(SQUASH);
    expect(block).not.toContain(OLD);
  });
});

describe('the end of a chat', () => {
  it('asks nothing and looks for no login with no new typed rule, and `hippo sleep` asks about other notes', async () => {
    await chat(A);
    await chat(B);
    const before = starts().length;
    await runCliOut(['remember', 'The billing standup is held at nine in room Aspen.']);
    await runCliOut(['remember', 'The billing standup now starts at ten thirty in room Birch.']);
    await chat('Please look at the billing standup page again');
    await chat(B);
    expect(starts()).toHaveLength(before);

    expect(await runCliOut(['sleep', '--no-learn'])).toMatch(/Sorted pairs: [1-9]/);
    expect(questions().at(-1)!.stdin).toContain('room Aspen');
  });

  it('has saved the chat before the question, so a slow answer holds up nothing', async () => {
    await chat(A);
    const waitFile = join(dir, 'go');
    claude({ waitFile });
    const ended = chat(B);
    await waitFor(() => questions().length === 1, { what: 'the question', timeoutMs: 20_000 });
    expect(saved()).toContain(B);
    expect(logText()).toContain('wrote handoff');
    writeFileSync(waitFile, '');
    await ended;
    await expectStart([B], [A]);
  });

  it.each<[string, () => void]>([
    ['no claude', noClaudeOnPath],
    ['no login', () => claude({ auth: status({ loggedIn: false }, 1) })],
    ['an API key that pays', () => claude({ auth: status({ loggedIn: true, authMethod: 'api_key' }) })],
    [
      'a login that can be billed by use',
      () => claude({ auth: status({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'enterprise' }) }),
    ],
    ['no word about the login in 10 seconds', () => claude({ auth: { hang: true } })],
  ])('asks nothing with %s, says so, and asks in a later chat', async (_name, set) => {
    await chat(A);
    set();
    await chat(B);
    expect(saved()).toContain(B);
    expect(questions()).toEqual([]);
    expect(logText()).toContain('no Claude plan was found; pair sorting skipped');
    expect(logText()).not.toContain('failed');
    await expectStart([A, B]);

    vi.stubEnv('PATH', withClaude);
    claude();
    await chat('Thanks, that is all');
    await expectStart([B], [A]);
  });

  it('keeps both rules when the plan gives no answer, and asks again', async () => {
    await chat(A);
    claude({ stdout: '', stderr: 'usage limit', exit: 1 });
    await chat(B);
    expect(logText()).toContain('pair sorting skipped');
    await expectStart([A, B]);
    claude();
    await chat('Thanks, that is all');
    await expectStart([B], [A]);
  });

  it('asks nothing with the switch off', async () => {
    setConfig(root, BASE);
    await chat(A);
    await chat(B);
    expect(starts()).toEqual([]);
    await expectStart([A, B]);
  });
});

describe('whose plan is asked', () => {
  const answers: Llm = { send: async () => ({ ok: true, text: TEN_REPLACED }) };

  async function sortWith(over: { sharedStore?: boolean; tenantId?: string; held?: boolean } = {}) {
    setConfig(root, BASE);
    await chat(A);
    await chat(B);
    setConfig(root, { ...ON, sharedStore: over.sharedStore === true });
    const ctx = apiCtx(root);
    const planLlm = vi.fn(async () => answers);
    const { consolidation } = ctx.store;
    if (over.held) await consolidation.claimSleep!();
    const infra = { ...ctx.infra, llm: undefined, planLlm };
    const sorted = await sortNewRules({ ...ctx, tenantId: over.tenantId ?? ctx.tenantId, infra });
    if (over.held) await consolidation.releaseSleep!();
    return { sorted: sorted.sortedPairs, looked: planLlm.mock.calls.length };
  }

  it('the person who runs hippo', async () => {
    expect(await sortWith()).toEqual({ sorted: { replaced: 1, clash: 0, same: 0 }, looked: 1 });
  });

  it.each([
    ['a shared store', { sharedStore: true }],
    ['another tenant', { tenantId: 'acme' }],
    ['a store that a sleep holds', { held: true }],
  ])('nobody for %s', async (_name, over) => {
    expect(await sortWith(over)).toEqual({ sorted: undefined, looked: 0 });
  });
});
