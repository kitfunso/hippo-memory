// The worker after a Codex session reads only what the save needs, however busy the Codex folder is.
import { beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { hippoRun } from '../_helpers/spawn-hippo.js';
import { initTestStore } from '../_helpers/store-template.js';

const KB = 1024;
const MB = 1024 * KB;
/** What the worker may read of a chat beyond its first line. */
const SPARE = 64 * KB;
const OWN = 'own.jsonl';
const RULE = 'Never deploy the Alder service on Friday';

// Forward slashes, since NODE_OPTIONS reads a backslash as an escape.
const PRELOAD = path.resolve(__dirname, '../_helpers/session-reads.cjs').split(path.sep).join('/');

let root: string;
let project: string;
let store: string;
let sessions: string;

function newFolder(): void {
  root = makeRoot('codex-reads', { init: false });
  project = path.join(root, 'project');
  store = path.join(project, '.hippo');
  sessions = path.join(root, '.codex', 'sessions', '2026');
  initTestStore(store);
  fs.mkdirSync(sessions, { recursive: true });
}

beforeEach(newFolder);

const line = <T>(type: string, payload: T): string =>
  `${JSON.stringify({ timestamp: '2026-12-01T10:00:00.000Z', type, payload })}\n`;
const said = (text: string): string =>
  line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });

/** A chat's first line, padded to `bytes` as Codex's own instructions pad it. */
function firstLine(cwd: string, bytes = 22 * KB): string {
  const bare = line('session_meta', { cwd, base_instructions: '' });
  return line('session_meta', { cwd, base_instructions: 'x'.repeat(bytes - bare.length) });
}

/** Writes a chat file, grown to `size` bytes, that changed `minutesAgo`. */
function writeChat(name: string, text: string, { minutesAgo = 1, size = 0 } = {}): void {
  const file = path.join(sessions, name);
  fs.writeFileSync(file, text);
  if (size > text.length) fs.truncateSync(file, size);
  const at = new Date(Date.now() - minutesAgo * 60_000);
  fs.utimesSync(file, at, at);
}

function writeOwnChat(text = said(`Remember this: ${RULE}.`)): void {
  writeChat(OWN, firstLine(project) + text, { minutesAgo: 9 });
}

interface Trouble {
  /** Files and folders that throw EBUSY. */
  readonly locked?: readonly string[];
  readonly goneBeforeStat?: string;
  readonly goneAfterStat?: string;
}

interface Reads {
  readonly bytes: Readonly<Record<string, number>>;
  readonly storeOpens: number;
}

/** Closes the Codex window of `project` whose history gained `typed`, and gives what the worker read. */
function closeWindow(typed: readonly string[] = [], trouble: Trouble = {}): Reads {
  const [codexHome, reads] = [path.join(root, '.codex'), path.join(root, 'reads')];
  const historyPath = path.join(codexHome, 'history.jsonl');
  fs.mkdirSync(reads);
  fs.writeFileSync(historyPath, typed.map((id) => `${JSON.stringify({ session_id: id })}\n`).join(''));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    HIPPO_HOME: path.join(root, 'global'),
    SESSION_READS_DIR: reads,
    SESSION_READS_TROUBLE: JSON.stringify(trouble),
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require "${PRELOAD}"`,
  };
  const paths = ['--codex-home', codexHome, '--history-path', historyPath, '--log-file', log()];
  const start = ['--start-offset', '0', '--started-at', String(Date.now() - 3_600_000)];
  const r = hippoRun(['__codex-session-end-worker', ...paths, ...start], { cwd: project, env });
  expect(r.status, r.stderr).toBe(0);
  const files = fs.readdirSync(reads).map((name): Reads => JSON.parse(fs.readFileSync(path.join(reads, name), 'utf8')));
  const bytes: Record<string, number> = {};
  for (const file of files) for (const [name, n] of Object.entries(file.bytes)) bytes[name] = (bytes[name] ?? 0) + n;
  return { bytes, storeOpens: files.reduce((sum, file) => sum + file.storeOpens, 0) };
}

const log = (): string => path.join(root, 'end.log');
const saved = (): string[] => loadAllEntries(store, 'default').map((entry) => entry.content);

describe('what the worker after a Codex session reads', () => {
  it('is only the start of the chats of other folders, whatever their size', () => {
    writeOwnChat();
    const lines = { usual: 22 * KB, long: 90 * KB, longest: 200 * KB };
    for (const [name, bytes] of Object.entries(lines)) {
      const chat = firstLine(path.join(root, name), bytes) + said(`Always start the Birch service of ${name}`);
      writeChat(`${name}-2.jsonl`, chat, { size: 2 * MB });
      writeChat(`${name}-4.jsonl`, chat, { size: 4 * MB });
    }
    const { bytes } = closeWindow();
    for (const [name, first] of Object.entries(lines)) {
      expect(bytes[`${name}-2.jsonl`], name).toBeLessThanOrEqual(first + SPARE);
      expect(bytes[`${name}-2.jsonl`], name).toBeGreaterThanOrEqual(first);
      expect(bytes[`${name}-4.jsonl`], name).toBe(bytes[`${name}-2.jsonl`]);
    }
    expect(saved().filter((text) => text.includes('Alder'))).not.toEqual([]);
    expect(saved().filter((text) => text.includes('Birch'))).toEqual([]);
  });

  it('is the start of another folder’s chat once, also when the history names that chat', () => {
    writeOwnChat();
    writeChat('theirs.jsonl', firstLine(path.join(root, 'theirs'), 40 * KB), { size: 2 * MB });
    expect(closeWindow(['theirs']).bytes['theirs.jsonl']).toBeLessThanOrEqual(40 * KB + SPARE);
    expect(saved().join()).toContain('Alder');
  });

  it('is its own chat once, apart from the first line', () => {
    const output = line('response_item', { type: 'function_call_output', output: 'cedar '.repeat(8 * KB) });
    const turns = Array.from({ length: 60 }, (_, i) => said(`Always use Alder tool ${i} for Birch part ${i}`) + output);
    writeOwnChat(turns.join(''));
    const { size } = fs.statSync(path.join(sessions, OWN));
    const read = closeWindow(['own']).bytes[OWN];
    expect(size).toBeGreaterThan(2 * MB);
    expect(read).toBeGreaterThanOrEqual(size);
    expect(read).toBeLessThanOrEqual(size + 22 * KB + SPARE);
    expect(saved().join()).toContain('Alder tool 59');
  });

  it('is the store through a few openings, not one for each step of the save', () => {
    writeOwnChat(Array.from({ length: 60 }, (_, i) => said(`Always use Alder tool ${i} for Birch part ${i}`)).join(''));
    expect(closeWindow(['own']).storeOpens).toBeLessThanOrEqual(8);
    expect(saved().join()).toContain('Alder tool 59');
  });

  it('is the next chat when one is locked or gone, and only a locked one is named in the log', () => {
    const troubles = {
      'a locked chat': { locked: ['theirs.jsonl'] },
      'a locked folder': { locked: ['theirs'] },
      'a chat gone before its size is read': { goneBeforeStat: 'theirs.jsonl' },
      'a chat gone before its first line is read': { goneAfterStat: 'theirs.jsonl' },
    } satisfies Record<string, Trouble>;
    const outcomes = Object.entries(troubles).map(([name, trouble]) => {
      newFolder();
      writeOwnChat();
      fs.mkdirSync(path.join(sessions, 'theirs'));
      writeChat('theirs.jsonl', firstLine(path.join(root, 'theirs')));
      closeWindow(['theirs'], trouble);
      const named = fs.readFileSync(log(), 'utf8').match(/codex sessions: skipped .*/g) ?? [];
      return [name, saved().join().includes('Alder') ? 'saved' : 'lost', named.length];
    });
    expect(outcomes).toEqual([
      ['a locked chat', 'saved', 1],
      ['a locked folder', 'saved', 1],
      ['a chat gone before its size is read', 'saved', 0],
      ['a chat gone before its first line is read', 'saved', 0],
    ]);
  });
});
