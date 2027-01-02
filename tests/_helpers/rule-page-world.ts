// The world of the rule page's own run: real session-end commands, a fake `claude` that answers from its own
// prompt, and a clock that the test moves.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import type { JsonObject } from '../../src/base/util/json.js';
import { switchedOn, type AutoOn, type RuleBook } from '../../src/domain/rule-page/book.js';
import type { RulePage } from '../../src/domain/rule-page/page.js';
import { readRuleBook, writeRuleBook } from '../../src/infra/rule-page-file.js';
import { fakeClaudeAnswers, fakeClaudeOnPath, type FakeAnswer } from './fake-claude.js';
import { makeRoot } from './make-root.js';
import { hippoRun, hippoRunAsync } from './spawn-hippo.js';
import { waitFor } from './wait-for.js';

export const DAY = '2026-12-10';
export const NOW = `${DAY}T12:00:00.000Z`;
export const SINCE = `${DAY}T09:00:00.000Z`;
export const A = 'walrus-works';
export const B = 'heron-house';
export const WALRUS = 'Always run the walrus sandbox before a release';
export const HERON = 'Always run the heron linter before a commit';
export const OTTER = 'Always write the otter dates in full';
export const PLAN = { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' };

export let dir: string;
let home: string;
export let global: string;
export let inA: string;
export let inB: string;
let record: string;
let chats = 0;
let minute = 0;

const project = (name: string, id: string): string => {
  const at = path.join(dir, name);
  fs.mkdirSync(path.join(at, '.git'), { recursive: true });
  fs.writeFileSync(path.join(at, '.hippo-project.json'), JSON.stringify({ id }));
  return at;
};

export const login = (status: JsonObject): FakeAnswer => ({ stdout: JSON.stringify(status) });
export const answerWith = (extra: FakeAnswer = {}): void =>
  fakeClaudeAnswers(dir, { echo: true, auth: login(PLAN), ...extra });

/** A new home, two projects and a fake `claude` for each test. */
export function eachTestInItsOwnWorld(): void {
  beforeEach(() => {
    minute = 0;
    dir = fs.realpathSync.native(makeRoot('auto', { init: false }));
    home = path.join(dir, 'home');
    fs.mkdirSync(home);
    global = fs.realpathSync.native(makeRoot('auto-global'));
    inA = project('a', A);
    inB = project('b', B);
    record = fakeClaudeOnPath(dir);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(home, '.claude'));
    vi.stubEnv('HIPPO_HOME', global);
    vi.stubEnv('HIPPO_TENANT', '');
    vi.stubEnv('HIPPO_READ_ONLY', '');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '');
    vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
    vi.stubEnv('HIPPO_FAKE_NOW', NOW);
    answerWith();
    seed();
  });
  afterEach(() => vi.unstubAllEnvs());
}

export function seed(auto: Partial<AutoOn> | 'off' = {}, pages: RuleBook['pages'] = {}): void {
  const on = auto === 'off' ? auto : { since: SINCE, ...auto };
  writeRuleBook(global, { version: 2, pages, nextLine: 500, readTo: null, builtAt: null, auto: on });
}

export function onDisk(): RuleBook {
  const file = readRuleBook(global);
  if (file.kind !== 'book') throw new Error(`no page on file: ${file.kind}`);
  return file.book;
}

export const auto = (): AutoOn => switchedOn(onDisk().auto)!;
export const lines = (key: string): string[] => (onDisk().pages[key]?.page?.lines ?? []).map((l) => l.text);

/** A time of the test's day; each call is a minute after the last one. */
export const next = (): string => new Date(Date.parse(`${DAY}T10:00:00.000Z`) + ++minute * 60_000).toISOString();

export interface Chat {
  readonly id: string;
  readonly file: string;
  readonly cwd: string;
}

export function say(chat: Chat, text: string, at = next()): string {
  const line = { type: 'user', timestamp: at, sessionId: chat.id, cwd: chat.cwd };
  fs.appendFileSync(chat.file, `${JSON.stringify({ ...line, message: { role: 'user', content: text } })}\n`);
  return at;
}

export function chat(cwd: string, ...texts: string[]): Chat {
  const id = `chat-${++chats}`;
  const folder = path.join(home, '.claude', 'projects', 'p');
  fs.mkdirSync(folder, { recursive: true });
  const made = { id, file: path.join(folder, `${id}.jsonl`), cwd };
  fs.writeFileSync(made.file, '');
  for (const text of texts) say(made, text);
  return made;
}

export const workerArgs = ({ id, file }: Chat, close: 'full' | 'notes'): string[] => {
  const named = ['--transcript', file, '--session-id', id, '--runtime', 'claude-code'];
  return ['__session-end-worker', ...named, '--close', close];
};

/** The worker of a reply (`notes`) or of a chat's end (`full`). */
export function worker(c: Chat, close: 'full' | 'notes' = 'full'): string {
  const r = hippoRun(workerArgs(c, close), { cwd: c.cwd, env: process.env });
  expect([r.status, r.status === 0 ? '' : r.stderr]).toEqual([0, '']);
  return r.stderr;
}

export const inBackground = (c: Chat) => hippoRunAsync(workerArgs(c, 'full'), { cwd: c.cwd, env: process.env });

export const rules = (...args: string[]): string => {
  const r = hippoRun(['rules', ...args], { cwd: inA, env: process.env });
  expect([args, r.status, r.status === 0 ? '' : r.stderr]).toEqual([args, 0, '']);
  return r.stdout;
};

interface Start {
  readonly argv: string[];
  readonly stdin: string | null;
  readonly cwd: string;
}

export const starts = (): Start[] =>
  fs.existsSync(record)
    ? fs
        .readFileSync(record, 'utf8')
        .split('\n')
        .filter((row) => row !== '')
        .map((row): Start => JSON.parse(row))
    : [];

/** The prompt of each model call. */
export const calls = (): string[] => starts().flatMap((s) => (s.argv.includes('-p') ? [String(s.stdin)] : []));

export const holding = (word: string): number => calls().filter((prompt) => prompt.includes(word)).length;

export const sessions = (): string => path.join(home, '.hippo', 'sessions');
export const marks = (): string[] =>
  fs.existsSync(sessions())
    ? fs
        .readdirSync(sessions())
        .filter((name) => name.includes('.unread'))
        .sort()
    : [];
export const markAt = (name: string): string => JSON.parse(fs.readFileSync(path.join(sessions(), name), 'utf8')).at;

export function mark(id: string, file: string, at = NOW, suffix = '.unread'): void {
  fs.mkdirSync(sessions(), { recursive: true });
  fs.writeFileSync(path.join(sessions(), `${id}${suffix}`), JSON.stringify({ file, at }));
}

/** A mark of a chat that is gone: a run that opens the chat files drops it. */
export const ghost = (): void => mark('ghost', path.join(dir, 'gone.jsonl'));

/** Holds each model answer until `free` is called. */
export function holdAnswers(extra: FakeAnswer = {}): () => void {
  const waitFile = path.join(dir, 'free');
  answerWith({ ...extra, waitFile });
  return () => fs.writeFileSync(waitFile, '');
}

export const called = (n: number): Promise<void> =>
  waitFor(() => calls().length >= n, { what: `model call ${n}`, timeoutMs: 20_000 });

const line = (n: number, text: string) => ({ n, text, project: null, from: [] });
export const paged = (...texts: [number, string][]): RulePage => ({
  version: 1,
  readTo: null,
  nextId: 1,
  notes: [],
  page: { builtAt: SINCE, joinedTo: null, lines: texts.map(([n, text]) => line(n, text)) },
  dropped: [],
});
