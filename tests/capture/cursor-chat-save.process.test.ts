// Cursor's beforeSubmitPrompt, afterAgentResponse and preCompact payloads, field for field as its hooks page documents them, through the built CLI.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeDirOfWorker } from '../../scripts/lib/remove-dir.mjs';
import { getHippoDbPath } from '../../src/db/index.js';
import type { JsonObject } from '../../src/base/util/json.js';
import { USER_MESSAGE_TAG } from '../../src/base/memory/entry.js';
import { compactionRows, scratch, type Scratch } from '../_helpers/compaction-hooks.js';
import { loadActiveTaskSnapshot, loadAllEntries } from '../_helpers/root-forms.js';
import { hippoRun, hippoRunAsync } from '../_helpers/spawn-hippo.js';
import { holdStoreWriteLock, releaseStoreWriteLock } from '../_helpers/store-write-lock.js';
import { initTestStore } from '../_helpers/store-template.js';
import { waitFor } from '../_helpers/wait-for.js';

const CHAT = '668320d2-2fd8-4888-b33c-2a466fec86e7';
const TURN_DONE = 'skip snapshot close: turn mode';
// A stored rule loses its final stop, so both kinds of row match these words.
const RULE = 'Always run the Birch checks before a deploy';
const DECISION = 'We decided to keep the Cedar queue in one table';
const GO_ON = '{"continue":true}';

let s: Scratch;
let cursorDir: string;
let holder: ChildProcess | null = null;

beforeEach(() => {
  s = scratch();
  initTestStore(s.hippoRoot);
  initTestStore(s.globalRoot);
  // A user hook runs in ~/.cursor, so no test may lean on the folder it starts in.
  cursorDir = path.join(s.dir, '.cursor');
  fs.mkdirSync(cursorDir);
});

afterEach(async () => {
  await releaseStoreWriteLock(holder);
  holder = null;
  removeDirOfWorker(s.dir);
});

type CursorEvent = 'beforeSubmitPrompt' | 'afterAgentResponse' | 'preCompact';
type Over = { folder?: string; generation?: string; transcript?: string | null };

function payload(event: CursorEvent, fields: JsonObject, over: Over = {}): string {
  return JSON.stringify({
    conversation_id: CHAT,
    generation_id: over.generation ?? '490b90b7-a2ce-4c2c-bb76-cb77b125df2f',
    model: 'grok-4.5',
    model_id: 'grok-4.5',
    model_params: [{ id: 'effort', value: 'max' }],
    hook_event_name: event,
    cursor_version: '1.7.2',
    workspace_roots: [over.folder ?? s.proj],
    user_email: null,
    transcript_path: over.transcript ?? null,
    ...fields,
  });
}
const prompt = (text: string, over?: Over): string =>
  payload('beforeSubmitPrompt', { prompt: text, attachments: [{ type: 'file', file_path: '/work/a.ts' }] }, over);
const reply = (text: string, over?: Over): string => payload('afterAgentResponse', { text }, over);
const compaction = (over?: Over): string =>
  payload(
    'preCompact',
    {
      trigger: 'auto',
      context_usage_percent: 85,
      context_tokens: 120000,
      context_window_size: 128000,
      message_count: 45,
      messages_to_compact: 30,
      is_first_compaction: true,
    },
    over,
  );

const logs = (name: string): string => path.join(s.dir, '.hippo', 'logs', name);
const read = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
const hookLines = (): string[] => read(logs('cursor-hooks.log')).split('\n').filter(Boolean);
/** Rows of the kind `tag` that hold `text`: an extracted rule or decision, or a typed message kept whole. */
const saved = (tag: string, text: string, root = s.hippoRoot): number =>
  loadAllEntries(root, 'default').filter((e) => e.tags.includes(tag) && e.content.includes(text)).length;
/** RULE and DECISION, each as the number of rows that hold it: the rule, the typed message, the decision. */
const savedChat = (root?: string): number[] => [
  saved('rule', RULE, root),
  saved(USER_MESSAGE_TAG, RULE, root),
  saved('decision', DECISION, root),
];
const turnFiles = (): string[] => {
  const dir = path.join(s.dir, '.hippo', 'sessions');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.turns.jsonl')) : [];
};
const turnText = (): string =>
  turnFiles()
    .map((name) => read(path.join(s.dir, '.hippo', 'sessions', name)))
    .join('');

/** The argv of the command that `hippo hook install cursor` wrote for `event`. */
function installedArgs(event: CursorEvent): string[] {
  const file = path.join(cursorDir, 'hooks.json');
  if (!fs.existsSync(file)) hippoRun(['hook', 'install', 'cursor'], { cwd: s.proj, env: s.env });
  // SAFETY: hippo wrote this file; a wrong shape throws here, which fails the test.
  const { hooks } = JSON.parse(read(file)) as { hooks: Record<string, { command: string }[]> };
  return (hooks[event]?.[0]?.command ?? 'no-such-hook').split(' ').slice(1);
}

/** Runs one hook command as Cursor does and checks what Cursor reads back: exit code and stdout. */
function fire(event: CursorEvent, stdin: string, answer: string): void {
  const r = hippoRun(installedArgs(event), { cwd: cursorDir, env: s.env, input: stdin });
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout.trim()).toBe(answer);
}

/** Waits until a detached worker has put `text` in the store. */
const landed = (tag: string, text: string, root?: string): Promise<void> =>
  waitFor(() => saved(tag, text, root) > 0, { what: `"${text}" in the store`, timeoutMs: 25_000, retryOnThrow: true });
/** Waits until the last worker has finished its run. */
const settled = (): Promise<void> =>
  waitFor(() => read(logs('cursor-sleep.log')).includes(TURN_DONE), { what: 'the worker', timeoutMs: 25_000 });

describe('a Cursor chat', () => {
  it('is saved while it runs: the prompt before any reply, then the reply, each once and in its own project', async () => {
    fire('beforeSubmitPrompt', prompt(RULE), GO_ON);
    await landed('rule', RULE);
    fire('afterAgentResponse', reply(DECISION), '{}');
    await landed('decision', DECISION);
    fire('beforeSubmitPrompt', prompt(RULE), GO_ON);
    fire('afterAgentResponse', reply(DECISION), '{}');
    fire('beforeSubmitPrompt', prompt('Now rename the Cedar table please', { generation: 'g2' }), GO_ON);
    await landed(USER_MESSAGE_TAG, 'rename the Cedar table');
    expect(savedChat()).toEqual([1, 1, 1]);
    expect(savedChat(s.globalRoot)).toEqual([0, 0, 0]);
    expect(turnText().trim().split('\n')).toHaveLength(3);
    expect(hookLines()).toHaveLength(5);
  });

  it('that fires one event in two processes at the same time saves it once', async () => {
    const both = [1, 2].map(() =>
      hippoRunAsync(installedArgs('beforeSubmitPrompt'), { cwd: cursorDir, env: s.env, input: prompt(RULE) }),
    );
    for (const r of await Promise.all(both)) expect([r.status, r.stdout.trim()]).toEqual([0, GO_ON]);
    await landed('rule', RULE);
    fire('afterAgentResponse', reply(DECISION), '{}');
    await landed('decision', DECISION);
    expect(savedChat()).toEqual([1, 1, 1]);
  });

  it('keeps a snapshot of the work before Cursor compacts, with a null transcript_path', async () => {
    fire('beforeSubmitPrompt', prompt(RULE), GO_ON);
    fire('afterAgentResponse', reply(DECISION), '{}');
    await landed('decision', DECISION);
    fire('preCompact', compaction(), '{}');
    const snapshot = loadActiveTaskSnapshot(s.hippoRoot, 'default');
    expect(snapshot).toMatchObject({ task: RULE });
    expect(turnFiles()).toEqual([`${snapshot?.sessionId}.turns.jsonl`]);
    expect(compactionRows(s.hippoRoot)).toEqual([]);
    expect(savedChat()).toEqual([1, 1, 1]);
  });

  it('that moves to another folder takes no text along', async () => {
    const folder = path.join(s.dir, 'other');
    const store = path.join(folder, '.hippo');
    fs.mkdirSync(path.join(folder, '.git'), { recursive: true });
    initTestStore(store);
    fire('beforeSubmitPrompt', prompt(RULE), GO_ON);
    fire('afterAgentResponse', reply(DECISION), '{}');
    await landed('decision', DECISION);
    fire('beforeSubmitPrompt', prompt('Never touch the Alder branch', { folder, generation: 'g2' }), GO_ON);
    await landed('rule', 'Alder', store);
    fire('preCompact', compaction({ folder, generation: 'g2' }), '{}');
    // The snapshot reads the whole turn file, also what an earlier save has passed.
    const snapshot = JSON.stringify(loadActiveTaskSnapshot(store, 'default'));
    expect(snapshot).toContain('Alder');
    expect(snapshot).not.toMatch(/Birch|Cedar/);
    expect(savedChat(store)).toEqual([0, 0, 0]);
    expect(saved('rule', 'Alder')).toBe(0);
  });

  it.each([
    ['as one word', (text: string) => text],
    ['with bold markers inside', (text: string) => `${text.slice(0, 7)}**${text.slice(7)}**`],
  ])('masks a secret %s and a mail address before the text reaches any file', async (_name, written) => {
    const key = `sk-ant-${'a1B2'.repeat(12)}`;
    const text = `Always use the key ${written(key)} and write to alder@**example.com** about Birch`;
    fire('beforeSubmitPrompt', prompt(text), GO_ON);
    await landed('rule', 'Birch');
    const files = [turnText(), read(logs('cursor-hooks.log')), read(logs('cursor-sleep.log'))].join('\n');
    const rows = JSON.stringify(loadAllEntries(s.hippoRoot, 'default'));
    for (const kept of [files, rows]) {
      expect(kept.replaceAll('**', '')).not.toContain(key);
      expect(kept.replaceAll('**', '')).not.toContain('alder@example.com');
    }
  });

  it('takes a payload that PowerShell wrapped in a byte order mark and CRLF', async () => {
    fire('beforeSubmitPrompt', `\uFEFF${prompt(RULE)}\r\n`, GO_ON);
    await landed('rule', RULE);
  });

  it('keeps no value that a pasted command passes to a secret flag', async () => {
    fire('beforeSubmitPrompt', prompt('run deploy --token q7Lm2vX9pR4tWk8z now'), GO_ON);
    expect(turnText()).toContain('[REDACTED]');
    expect(turnText()).not.toContain('q7Lm2vX9pR4tWk8z');
  });

  it('goes on after a hook that was stopped while it wrote', async () => {
    fire('beforeSubmitPrompt', prompt(RULE), GO_ON);
    await landed('rule', RULE);
    const [name] = turnFiles();
    fs.appendFileSync(path.join(s.dir, '.hippo', 'sessions', name), '{"type":"user","mess');
    fire('afterAgentResponse', reply(DECISION), '{}');
    await landed('decision', DECISION);
    expect(savedChat()).toEqual([1, 1, 1]);
  });
});

interface Unusable {
  readonly event?: CursorEvent;
  readonly stdin: string;
  readonly answer: string;
  readonly why: string;
}

describe('a Cursor payload hippo cannot use', () => {
  const CASES = {
    'a cut payload': () => ({ stdin: prompt(RULE).slice(0, 120), answer: GO_ON, why: 'not a JSON object' }),
    'an empty payload': () => ({ stdin: '', answer: GO_ON, why: 'no payload' }),
    'another event': () => ({
      stdin: prompt(RULE).replace('beforeSubmitPrompt', 'sessionStart'),
      answer: GO_ON,
      why: 'another event',
    }),
    'a chat id that is a path': () => ({
      stdin: prompt(RULE).replace(CHAT, '../../birch'),
      answer: GO_ON,
      why: 'no conversation id',
    }),
    'an empty prompt': () => ({ stdin: prompt(' '), answer: GO_ON, why: 'no text' }),
    'no workspace folder': () => ({
      stdin: payload('afterAgentResponse', { text: RULE, workspace_roots: [] }),
      answer: '{}',
      why: 'no workspace folder',
    }),
    'a folder that is gone': () => ({
      stdin: reply(RULE, { folder: path.join(s.dir, 'gone') }),
      answer: '{}',
      why: 'cannot be entered',
    }),
    'a compaction with no message kept yet': () => ({
      event: 'preCompact',
      stdin: compaction(),
      answer: '{}',
      why: 'no message of this chat',
    }),
  } satisfies Record<string, () => Unusable>;

  it.each(Object.entries(CASES))('(%s) is answered, saves nothing anywhere and is named in the log', (_name, make) => {
    const { event = 'beforeSubmitPrompt', stdin, answer, why }: Unusable = make();
    fire(event, stdin, answer);
    expect(hookLines().at(-1)).toContain(why);
    expect(hookLines().at(-1)).not.toContain('null:');
    expect([turnFiles(), read(logs('cursor-sleep.log'))]).toEqual([[], '']);
    for (const root of [s.hippoRoot, s.globalRoot]) expect(loadAllEntries(root, 'default')).toEqual([]);
  });

  it('writes nothing where no store exists', () => {
    const bare = { ...s.env, HIPPO_HOME: path.join(s.dir, 'none') };
    const folder = path.join(s.dir, 'bare');
    fs.mkdirSync(folder);
    const r = hippoRun(installedArgs('beforeSubmitPrompt'), {
      cwd: cursorDir,
      env: bare,
      input: prompt(RULE, { folder }),
    });
    expect([r.status, r.stdout.trim()]).toEqual([0, GO_ON]);
    expect([turnFiles(), fs.existsSync(path.join(folder, '.hippo'))]).toEqual([[], false]);
  });
});

describe('a huge Cursor message', () => {
  it('sent twice is kept once, cut, and still gives its rule', async () => {
    const text = `${RULE}\n\n${'cedar '.repeat(200_000)}`;
    fire('beforeSubmitPrompt', prompt(text), GO_ON);
    fire('beforeSubmitPrompt', prompt(text), GO_ON);
    await landed('rule', RULE);
    await settled();
    expect(turnText().trim().split('\n')).toHaveLength(1);
    expect(turnText().length).toBeLessThan(300_000);
    expect(hookLines()[0]).toContain('cut');
    expect(saved('rule', RULE)).toBe(1);
  });
});

describe('a Claude Code hook of hippo that Cursor runs too', () => {
  const claudeLog = (): string => logs('claude-code-sleep.log');
  const imported = (verb: string): void => {
    const file = path.join(s.dir, 'chat.jsonl');
    fs.writeFileSync(
      file,
      `${JSON.stringify({ type: 'user', cwd: s.proj, message: { role: 'user', content: RULE } })}\n`,
    );
    const stdin = payload('preCompact', { session_id: CHAT, cwd: s.proj }, { transcript: file });
    const r = hippoRun([verb, '--log-file', claudeLog()], { cwd: s.proj, env: s.env, input: stdin });
    expect(r.status, r.stderr).toBe(0);
  };

  it.each(['session-end', 'pre-compact'])("(%s) does nothing beside hippo's own Cursor hooks, and says so", (verb) => {
    installedArgs('preCompact');
    imported(verb);
    expect(hookLines().at(-1)).toContain(`${verb}: skip: a Claude Code hook`);
    expect([read(claudeLog()), loadActiveTaskSnapshot(s.hippoRoot, 'default')]).toEqual(['', null]);
  });

  it.each([
    ['session-end', 'none', []],
    ['pre-compact', 'none', []],
    ['session-end', 'only preCompact', ['beforeSubmitPrompt', 'afterAgentResponse']],
  ])('(%s) works as before where hippo has no Cursor hook for it: %s', async (verb, _left, removed) => {
    if (removed.length > 0) {
      installedArgs('preCompact');
      const file = path.join(cursorDir, 'hooks.json');
      const settings = JSON.parse(read(file));
      for (const event of removed) delete settings.hooks[event];
      fs.writeFileSync(file, JSON.stringify(settings));
    }
    imported(verb);
    await waitFor(() => read(claudeLog()) !== '', { what: 'the log of the Claude Code hook', timeoutMs: 25_000 });
    expect(hookLines()).toEqual([]);
  });
});

describe('a Cursor message while another process holds the store', () => {
  it('is answered while the lock is held, and saved once with the next message', async () => {
    holder = await holdStoreWriteLock(getHippoDbPath(s.hippoRoot), 60_000);
    fire('beforeSubmitPrompt', prompt(RULE), GO_ON);
    expect(holder.exitCode).toBeNull();
    const failed = 'session-end: capture failed';
    await waitFor(() => read(logs('cursor-sleep.log')).includes(failed), {
      what: 'the failed save',
      timeoutMs: 40_000,
    });
    await releaseStoreWriteLock(holder);
    fire('afterAgentResponse', reply(DECISION), '{}');
    await landed('decision', DECISION);
    expect(savedChat()).toEqual([1, 1, 1]);
    expect(read(logs('cursor-sleep.log'))).toContain(failed);
  }, 90_000);
});
