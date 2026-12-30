// Codex's PreCompact and PostCompact payloads, field for field as its hooks page documents them, through the built CLI.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeDirOfWorker } from '../../scripts/lib/remove-dir.mjs';
import { getHippoDbPath } from '../../src/db/index.js';
import type { JsonObject, JsonValue } from '../../src/base/util/json.js';
import { USER_MESSAGE_TAG } from '../../src/base/memory/entry.js';
import { compactionRows, scratch, type Scratch } from '../_helpers/compaction-hooks.js';
import { loadActiveTaskSnapshot, loadAllEntries, saveActiveTaskSnapshot } from '../_helpers/root-forms.js';
import { hippoRun } from '../_helpers/spawn-hippo.js';
import { holdStoreWriteLock, releaseStoreWriteLock } from '../_helpers/store-write-lock.js';
import { initTestStore } from '../_helpers/store-template.js';
import { waitFor } from '../_helpers/wait-for.js';

const SESSION = '019a0000-1111-7222-8333-444455556666';
const TURN_DONE = 'skip snapshot close: turn mode';
// A stored rule loses its final stop, so both kinds of row match these words.
const RULE = 'Always run the Birch checks before a deploy';
const DECISION = 'We decided to keep the Cedar queue in one table';

let s: Scratch;
let holder: ChildProcess | null = null;

beforeEach(() => {
  s = scratch();
  initTestStore(s.hippoRoot);
  initTestStore(s.globalRoot);
});

afterEach(async () => {
  await releaseStoreWriteLock(holder);
  holder = null;
  removeDirOfWorker(s.dir);
});

const line = (value: JsonObject): string => `${JSON.stringify(value)}\n`;
const meta = (source: JsonValue = 'cli'): string =>
  line({ type: 'session_meta', payload: { id: SESSION, cwd: s.proj, source } });
const said = (role: 'user' | 'assistant', text: string): string => {
  const type = role === 'user' ? 'input_text' : 'output_text';
  return line({ type: 'response_item', payload: { type: 'message', role, content: [{ type, text }] } });
};
const chat = (): string => meta() + said('user', RULE) + said('assistant', DECISION);

function writeRollout(text: string): string {
  const file = path.join(s.dir, '.codex', 'sessions', `rollout-2026-12-30T10-00-00-${SESSION}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

type CompactEvent = 'PreCompact' | 'PostCompact';
const payload = (event: CompactEvent, transcript: string | null, trigger = 'auto'): string =>
  JSON.stringify({
    session_id: SESSION,
    transcript_path: transcript,
    cwd: s.proj,
    hook_event_name: event,
    model: 'gpt-5.5-codex',
    turn_id: 'turn_7',
    trigger,
  });

const hookLog = (): string => path.join(s.dir, '.hippo', 'logs', 'pre-compact.log');
const workerLog = (): string => path.join(s.dir, '.hippo', 'logs', 'codex-sleep.log');
const read = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
const rows = (root = s.hippoRoot) => loadAllEntries(root, 'default');
/** Rows of the kind `tag` that hold `text`: an extracted rule or decision, or a typed message kept whole. */
const saved = (tag: string, text: string): number =>
  rows().filter((e) => e.tags.includes(tag) && e.content.includes(text)).length;
/** The rule and the decision of `chat()`, each as the number of rows that hold it. */
const savedChat = (): number[] => [saved('rule', RULE), saved(USER_MESSAGE_TAG, RULE), saved('decision', DECISION)];

/** The argv of the command that `hippo hook install codex` wrote for `event`. */
function installedArgs(event: CompactEvent | 'SessionStart'): string[] {
  const file = path.join(s.dir, '.codex', 'hooks.json');
  if (!fs.existsSync(file)) hippoRun(['hook', 'install', 'codex'], { cwd: s.proj, env: s.env });
  // SAFETY: hippo wrote this file; a wrong shape throws here, which fails the test.
  const { hooks } = JSON.parse(read(file)) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
  return (hooks[event]?.[0]?.hooks[0]?.command ?? 'no-such-hook').split(' ').slice(1);
}

/** Runs the command hippo installs for `event`, which must end well and print nothing. */
function fire(event: CompactEvent, stdin: string): void {
  const r = hippoRun(installedArgs(event), { cwd: s.proj, env: s.env, input: stdin });
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout).toBe('');
}

/** Fires the hook and waits until the worker it started has written its last line. */
async function fireAndWait(event: CompactEvent, stdin: string): Promise<void> {
  fs.rmSync(workerLog(), { force: true });
  fire(event, stdin);
  await waitFor(() => read(workerLog()).includes(TURN_DONE), { what: `the ${event} worker`, timeoutMs: 25_000 });
}

describe('a Codex compaction', () => {
  it.each(['manual', 'auto'])('(%s) saves what was said once, and the snapshot names the work', async (trigger) => {
    const rollout = writeRollout(chat());
    await fireAndWait('PreCompact', payload('PreCompact', rollout, trigger));
    expect(savedChat()).toEqual([1, 1, 1]);
    const before = rows().length;
    const snapshot = loadActiveTaskSnapshot(s.hippoRoot, 'default');
    expect(snapshot).toMatchObject({ sessionId: SESSION, task: RULE });
    expect(snapshot?.nextStep).toContain('Cedar queue');

    await fireAndWait('PostCompact', payload('PostCompact', rollout, trigger));
    await fireAndWait('PreCompact', payload('PreCompact', rollout, trigger));
    expect([savedChat(), rows().length]).toEqual([[1, 1, 1], before]);
    expect([rows(s.globalRoot).length, compactionRows(s.hippoRoot).length]).toEqual([0, 0]);
  });

  it('gives the task back to the session that starts again after it', async () => {
    await fireAndWait('PreCompact', payload('PreCompact', writeRollout(chat())));
    const common = { session_id: SESSION, transcript_path: null, cwd: s.proj, model: 'gpt-5.5-codex' };
    const stdin = JSON.stringify({ ...common, hook_event_name: 'SessionStart', source: 'compact' });
    const r = hippoRun(installedArgs('SessionStart'), { cwd: s.proj, env: s.env, input: stdin });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`Task: ${RULE}`);
  });
});

describe('a Codex compaction hippo cannot read', () => {
  const kept = { task: 'Write the Alder plan', summary: 's', nextStep: 'n', source: 'cli', sessionId: SESSION };

  /** Each case gives the hook's stdin and the words its log line must hold. */
  const CASES = {
    'a null transcript_path': () => ({ stdin: payload('PreCompact', null), why: 'transcript_path is null' }),
    'a cut payload': () => ({ stdin: payload('PreCompact', writeRollout(chat())).slice(0, 90), why: 'skip:' }),
    'an empty payload': () => ({ stdin: '', why: 'skip:' }),
    'a transcript that is gone': () => ({
      stdin: payload('PreCompact', path.join(s.dir, 'gone.jsonl')),
      why: 'cannot be read',
    }),
    'an unknown format': () => ({
      stdin: payload('PreCompact', writeRollout(line({ kind: 'turn', said: RULE }))),
      why: 'not a Codex rollout',
    }),
    'a transcript with its start cut off': () => ({
      stdin: payload('PreCompact', writeRollout(chat().slice(20))),
      why: 'not a Codex rollout',
    }),
    "a sub-agent's transcript": () => ({
      stdin: payload('PreCompact', writeRollout(meta({ subagent: 'review' }) + chat().split('\n').slice(1).join('\n'))),
      why: 'run by a program',
    }),
    'a codex exec transcript': () => ({
      stdin: payload('PreCompact', writeRollout(meta('exec') + chat().split('\n').slice(1).join('\n'))),
      why: 'run by a program',
    }),
  } satisfies Record<string, () => { stdin: string; why: string }>;

  it.each(Object.entries(CASES))('(%s) saves nothing, keeps the snapshot and says why in the log', (_name, make) => {
    saveActiveTaskSnapshot(s.hippoRoot, 'default', kept);
    const { stdin, why } = make();
    fire('PreCompact', stdin);
    fire('PostCompact', stdin.replace('PreCompact', 'PostCompact'));
    const lines = read(hookLog()).trim().split('\n');
    expect(lines).toHaveLength(2);
    for (const text of lines) expect(text).toContain(why);
    expect(loadAllEntries(s.hippoRoot, 'default')).toEqual([]);
    expect(loadActiveTaskSnapshot(s.hippoRoot, 'default')).toMatchObject({ task: kept.task, sessionId: SESSION });
    expect(read(workerLog())).toBe('');
  });

  it('saves the whole lines of a transcript whose last line is cut', async () => {
    const rollout = writeRollout(chat() + said('user', 'Never touch the Alder branch.').slice(0, 60));
    await fireAndWait('PreCompact', payload('PreCompact', rollout));
    expect(savedChat()).toEqual([1, 1, 1]);
    expect(rows().filter((e) => e.content.includes('Alder'))).toEqual([]);
  });
});

describe('a long Codex chat', () => {
  it('keeps a rule from its first message, behind 60 more turns and 5 MB of tool output', async () => {
    const filler = Array.from(
      { length: 60 },
      (_, i) => said('user', `Now look at file number ${i} please`) + said('assistant', `File ${i} looks fine.`),
    );
    const output = line({ type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(5e6) } });
    await fireAndWait('PreCompact', payload('PreCompact', writeRollout(chat() + output + filler.join(''))));
    expect(savedChat()).toEqual([1, 1, 1]);
    expect([0, 59].map((i) => saved(USER_MESSAGE_TAG, `file number ${i} `))).toEqual([1, 1]);
  });
});

describe('one long Codex turn', () => {
  it('keeps a decision from the first of 15 replies to one prompt', async () => {
    const replies = Array.from({ length: 14 }, (_, i) => said('assistant', `Step ${i} is under way.`)).join('');
    const rollout = writeRollout(chat() + replies);
    await fireAndWait('PreCompact', payload('PreCompact', rollout));
    await fireAndWait('PostCompact', payload('PostCompact', rollout));
    expect(savedChat()).toEqual([1, 1, 1]);
  });
});

describe('a Codex compaction while another process holds the store', () => {
  it('is saved by the second hook, and the log keeps the line of the first try', async () => {
    const rollout = writeRollout(chat());
    holder = await holdStoreWriteLock(getHippoDbPath(s.hippoRoot), 60_000);
    fire('PreCompact', payload('PreCompact', rollout));
    const failed = 'session-end: capture failed';
    await waitFor(() => read(workerLog()).includes(failed), { what: 'the failed save', timeoutMs: 25_000 });
    await releaseStoreWriteLock(holder);
    expect(savedChat()).toEqual([0, 0, 0]);
    fire('PostCompact', payload('PostCompact', rollout));
    await waitFor(() => read(workerLog()).includes('capture complete'), { what: 'the second save', timeoutMs: 25_000 });
    expect(savedChat()).toEqual([1, 1, 1]);
    expect(read(workerLog())).toContain(failed);
  });
});
