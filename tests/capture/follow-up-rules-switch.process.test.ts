// Capture calls the model only for a whole capture with capture.followUpRules on and a key set.
// Real CLI verbs and stores in this process; fetch is stubbed, so nothing leaves the machine.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { initGitRepo } from '../_helpers/churn-git-repo.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';

const RULE_SENTENCE =
  "Clean build: `./mvnw clean package -DskipTests --batch-mode`, because the project's maintainers require it";

let dir: string;
let cwd: string;
let globalRoot: string;
let transcript: string;
let modelCalls: number;

function writeConfig(followUpRules: string, root = globalRoot): void {
  const config = { capture: { followUpRules }, embeddings: { enabled: false } };
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));
}

function envWith(key: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HIPPO_HOME: globalRoot, HOME: dir, USERPROFILE: dir };
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.HIPPO_SESSION_ID;
  if (key === null) delete env.ANTHROPIC_API_KEY;
  else env.ANTHROPIC_API_KEY = key;
  return env;
}

function sessionEnd(extra: string[], key: string | null = 'test-key', more: NodeJS.ProcessEnv = {}) {
  const args = ['__session-end-worker', '--transcript', transcript, '--session-id', 'sess-follow-up', ...extra];
  return runCliAs([...args, '--log-file', path.join(dir, 'session-end.log')], {
    cwd,
    env: { ...envWith(key), ...more },
  });
}

beforeEach(() => {
  dir = makeRoot('follow-up-switch', { init: false });
  cwd = path.join(dir, 'work');
  fs.mkdirSync(cwd);
  globalRoot = path.join(dir, 'global');
  initTestStore(globalRoot);
  transcript = path.join(dir, 'session.jsonl');
  const timestamp = new Date(Date.now() - 60_000).toISOString();
  const lines = [
    {
      type: 'user',
      timestamp,
      message: { role: 'user', content: 'Please add ctx.disableCompression() to the Context.' },
    },
    { type: 'assistant', timestamp, message: { role: 'assistant', content: [{ type: 'text', text: 'Added it.' }] } },
    { type: 'user', timestamp, message: { role: 'user', content: `${RULE_SENTENCE}. Please fix it.` } },
  ];
  fs.writeFileSync(transcript, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  modelCalls = 0;
  const reply = {
    content: [{ type: 'text', text: '[{"i": 0, "s": [0]}]' }],
    usage: { input_tokens: 812, output_tokens: 37 },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      if (String(input instanceof Request ? input.url : input).includes('api.anthropic.com')) modelCalls++;
      return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const contents = (): string[] => loadAllEntries(globalRoot, 'default').map((entry) => entry.content);

describe('capture.followUpRules', () => {
  it('a session end with the switch on and a key asks the model once and stores its pick', async () => {
    writeConfig('model');
    initGitRepo(cwd);
    expect((await sessionEnd([])).status).toBe(0);
    expect(modelCalls).toBe(1);
    expect(contents()).toEqual([RULE_SENTENCE]);
    // A harness prices the call from this line in the session-end log.
    expect(fs.readFileSync(path.join(dir, 'session-end.log'), 'utf8')).toContain(
      'follow-up rules: model=claude-sonnet-5-5 input_tokens=812 output_tokens=37',
    );
  });

  it('an endpoint route sends the call there and prices it under the endpoint model', async () => {
    writeConfig('model');
    initGitRepo(cwd);
    const urls: string[] = [];
    const reply = {
      choices: [{ message: { content: '[{"i": 0, "s": [0]}]' } }],
      usage: { prompt_tokens: 812, completion_tokens: 37 },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        urls.push(String(input instanceof Request ? input.url : input));
        return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
      }),
    );
    const endpoint = { HIPPO_LLM_BASE_URL: 'https://llm.internal/v1', HIPPO_LLM_MODEL: 'qwen-local' };
    expect((await sessionEnd([], null, endpoint)).status).toBe(0);
    expect(urls).toEqual(['https://llm.internal/v1/chat/completions']);
    expect(contents()).toEqual([RULE_SENTENCE]);
    expect(fs.readFileSync(path.join(dir, 'session-end.log'), 'utf8')).toContain(
      'follow-up rules: model=qwen-local input_tokens=812 output_tokens=37',
    );
  });

  it('hippo capture --last-session takes the same path in a project store', async () => {
    const projectRoot = path.join(cwd, '.hippo');
    initTestStore(projectRoot);
    writeConfig('model', projectRoot);
    const result = await runCliAs(['capture', '--last-session', '--transcript', transcript], {
      cwd,
      env: envWith('test-key'),
    });
    expect(result.status).toBe(0);
    expect(modelCalls).toBe(1);
    expect(loadAllEntries(projectRoot, 'default').map((entry) => entry.content)).toEqual([RULE_SENTENCE]);
  });

  it('hippo capture --global names no project, so it never asks the model', async () => {
    writeConfig('model');
    const args = ['capture', '--last-session', '--transcript', transcript, '--global'];
    expect((await runCliAs(args, { cwd, env: envWith('test-key') })).status).toBe(0);
    expect(modelCalls).toBe(0);
  });

  it.each(['turn', 'notes'])('a per-reply save (%s) never asks the model', async (close) => {
    writeConfig('model');
    expect((await sessionEnd(['--close', close])).status).toBe(0);
    expect(modelCalls).toBe(0);
  });

  it('a session end asks the model about the whole chat, also about what a reply save read', async () => {
    writeConfig('model');
    initGitRepo(cwd);
    expect((await sessionEnd(['--close', 'notes'])).status).toBe(0);
    expect(modelCalls).toBe(0);
    expect((await sessionEnd([])).status).toBe(0);
    expect(modelCalls).toBe(1);
    // The pinned rule replaces the plain note of the reply save.
    const live = loadAllEntries(globalRoot, 'default').filter((entry) => !entry.supersededBy);
    expect(live.map((entry) => [entry.content, entry.pinned])).toEqual([[RULE_SENTENCE, true]]);
  });

  it.each(['user-message', 'capture'])('a deleted %s row stays out of the rules at the session end', async (source) => {
    const projectRoot = path.join(cwd, '.hippo');
    initTestStore(projectRoot);
    writeConfig('model', projectRoot);
    const holding = () => loadAllEntries(projectRoot, 'default').filter((entry) => entry.content.includes('./mvnw'));
    expect((await sessionEnd(['--close', 'notes'])).status).toBe(0);
    const deleted = holding().find((entry) => entry.source === source)!;
    const args = ['forget', deleted.id, ...(source === 'capture' ? [] : ['--archive', '--reason', 'wrong'])];
    expect((await runCliAs(args, { cwd, env: envWith(null) })).status).toBe(0);
    const left = holding().map((entry) => [entry.id, entry.pinned]);
    expect(left).toHaveLength(1);
    expect((await sessionEnd([])).status).toBe(0);
    expect(modelCalls).toBe(1);
    expect(holding().map((entry) => [entry.id, entry.pinned])).toEqual(left);
  });

  it('the switch off never asks the model', async () => {
    writeConfig('off');
    expect((await sessionEnd([])).status).toBe(0);
    expect(modelCalls).toBe(0);
  });

  it('a store with no config never asks the model', async () => {
    initGitRepo(cwd);
    expect((await sessionEnd([])).status).toBe(0);
    expect(modelCalls).toBe(0);
  });

  it('no key never asks the model, and says why', async () => {
    writeConfig('model');
    const result = await sessionEnd([], null);
    expect(result.status).toBe(0);
    expect(modelCalls).toBe(0);
    // A real session-end worker has no stderr to read, so the capture log must say it.
    expect(fs.readFileSync(path.join(dir, 'session-end.log'), 'utf8')).toContain('ANTHROPIC_API_KEY is not set');
    const projectRoot = path.join(cwd, '.hippo');
    initTestStore(projectRoot);
    writeConfig('model', projectRoot);
    const args = ['capture', '--last-session', '--transcript', transcript];
    const manual = await runCliAs(args, { cwd, env: envWith(null) });
    expect(manual.stderr).toContain('ANTHROPIC_API_KEY is not set');
  });
});
