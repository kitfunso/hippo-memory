// The run that changes the rule page by itself: the real session-end commands, a fake `claude` that answers
// from its own prompt, and a clock that the test moves.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JsonObject } from '../../src/base/util/json.js';
import { switchedOn, type AutoOn, type RuleBook } from '../../src/domain/rule-page/book.js';
import type { RulePage } from '../../src/domain/rule-page/page.js';
import { oldPagePath, readRuleBook, writeRuleBook } from '../../src/infra/rule-page-file.js';
import { fakeClaudeAnswers, fakeClaudeOnPath, type FakeAnswer } from '../_helpers/fake-claude.js';
import { pageLockHeldUntilWait } from '../_helpers/page-lock-held.js';
import { makeRoot } from '../_helpers/make-root.js';
import { hippoRun, hippoRunAsync } from '../_helpers/spawn-hippo.js';
import { waitFor } from '../_helpers/wait-for.js';

const DAY = '2026-12-10';
const NOW = `${DAY}T12:00:00.000Z`;
const SINCE = `${DAY}T09:00:00.000Z`;
const A = 'walrus-works';
const B = 'heron-house';
const WALRUS = 'Always run the walrus sandbox before a release';
const HERON = 'Always run the heron linter before a commit';
const OTTER = 'Always write the otter dates in full';
const PLAN = { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' };

let dir: string;
let home: string;
let global: string;
let inA: string;
let inB: string;
let record: string;
let chats = 0;
let minute = 0;

const project = (name: string, id: string): string => {
  const at = path.join(dir, name);
  fs.mkdirSync(path.join(at, '.git'), { recursive: true });
  fs.writeFileSync(path.join(at, '.hippo-project.json'), JSON.stringify({ id }));
  return at;
};

const login = (status: JsonObject): FakeAnswer => ({ stdout: JSON.stringify(status) });
const answerWith = (extra: FakeAnswer = {}): void =>
  fakeClaudeAnswers(dir, { echo: true, auth: login(PLAN), ...extra });

beforeEach(() => {
  minute = 0;
  dir = fs.realpathSync(makeRoot('auto', { init: false }));
  home = path.join(dir, 'home');
  fs.mkdirSync(home);
  global = fs.realpathSync(makeRoot('auto-global'));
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

function seed(auto: Partial<AutoOn> | 'off' = {}, pages: RuleBook['pages'] = {}): void {
  const on = auto === 'off' ? auto : { since: SINCE, ...auto };
  writeRuleBook(global, { version: 2, pages, nextLine: 500, readTo: null, builtAt: null, auto: on });
}

function onDisk(): RuleBook {
  const file = readRuleBook(global);
  if (file.kind !== 'book') throw new Error(`no page on file: ${file.kind}`);
  return file.book;
}

const auto = (): AutoOn => switchedOn(onDisk().auto)!;
const lines = (key: string): string[] => (onDisk().pages[key]?.page?.lines ?? []).map((l) => l.text);

/** A time of the test's day; each call is a minute after the last one. */
const next = (): string => new Date(Date.parse(`${DAY}T10:00:00.000Z`) + ++minute * 60_000).toISOString();

interface Chat {
  readonly id: string;
  readonly file: string;
  readonly cwd: string;
}

function say(chat: Chat, text: string, at = next()): string {
  const line = { type: 'user', timestamp: at, sessionId: chat.id, cwd: chat.cwd };
  fs.appendFileSync(chat.file, `${JSON.stringify({ ...line, message: { role: 'user', content: text } })}\n`);
  return at;
}

function chat(cwd: string, ...texts: string[]): Chat {
  const id = `chat-${++chats}`;
  const folder = path.join(home, '.claude', 'projects', 'p');
  fs.mkdirSync(folder, { recursive: true });
  const made = { id, file: path.join(folder, `${id}.jsonl`), cwd };
  fs.writeFileSync(made.file, '');
  for (const text of texts) say(made, text);
  return made;
}

const workerArgs = ({ id, file }: Chat, close: 'full' | 'notes'): string[] => {
  const named = ['--transcript', file, '--session-id', id, '--runtime', 'claude-code'];
  return ['__session-end-worker', ...named, '--close', close];
};

/** The worker of a reply (`notes`) or of a chat's end (`full`). */
function worker(c: Chat, close: 'full' | 'notes' = 'full'): string {
  const r = hippoRun(workerArgs(c, close), { cwd: c.cwd, env: process.env });
  expect([r.status, r.status === 0 ? '' : r.stderr]).toEqual([0, '']);
  return r.stderr;
}

const inBackground = (c: Chat) => hippoRunAsync(workerArgs(c, 'full'), { cwd: c.cwd, env: process.env });

const rules = (...args: string[]): string => {
  const r = hippoRun(['rules', ...args], { cwd: inA, env: process.env });
  expect([args, r.status, r.status === 0 ? '' : r.stderr]).toEqual([args, 0, '']);
  return r.stdout;
};

interface Start {
  readonly argv: string[];
  readonly stdin: string | null;
  readonly cwd: string;
}

const starts = (): Start[] =>
  fs.existsSync(record)
    ? fs
        .readFileSync(record, 'utf8')
        .split('\n')
        .filter((row) => row !== '')
        .map((row): Start => JSON.parse(row))
    : [];

/** The prompt of each model call. */
const calls = (): string[] => starts().flatMap((s) => (s.argv.includes('-p') ? [String(s.stdin)] : []));

const holding = (word: string): number => calls().filter((prompt) => prompt.includes(word)).length;

const sessions = (): string => path.join(home, '.hippo', 'sessions');
const marks = (): string[] =>
  fs.existsSync(sessions())
    ? fs
        .readdirSync(sessions())
        .filter((name) => name.includes('.unread'))
        .sort()
    : [];
const markAt = (name: string): string => JSON.parse(fs.readFileSync(path.join(sessions(), name), 'utf8')).at;

function mark(id: string, file: string, at = NOW, suffix = '.unread'): void {
  fs.mkdirSync(sessions(), { recursive: true });
  fs.writeFileSync(path.join(sessions(), `${id}${suffix}`), JSON.stringify({ file, at }));
}

/** A mark of a chat that is gone: a run that opens the chat files drops it. */
const ghost = (): void => mark('ghost', path.join(dir, 'gone.jsonl'));

/** Holds each model answer until `free` is called. */
function holdAnswers(extra: FakeAnswer = {}): () => void {
  const waitFile = path.join(dir, 'free');
  answerWith({ ...extra, waitFile });
  return () => fs.writeFileSync(waitFile, '');
}

const called = (n: number): Promise<void> =>
  waitFor(() => calls().length >= n, { what: `model call ${n}`, timeoutMs: 20_000 });

const line = (n: number, text: string) => ({ n, text, project: null, from: [] });
const paged = (...texts: [number, string][]): RulePage => ({
  version: 1,
  readTo: null,
  nextId: 1,
  notes: [],
  page: { builtAt: SINCE, joinedTo: null, lines: texts.map(([n, text]) => line(n, text)) },
  dropped: [],
});

describe('a run and the typed build', () => {
  it('T1 a typed build after runs reads the chat files itself and makes the page again', () => {
    worker(chat(inA, WALRUS));
    const before = calls().length;
    rules('build');
    const after = calls().slice(before);
    expect(after.filter((prompt) => prompt.includes(WALRUS)).length).toBeGreaterThanOrEqual(2);
    // The fake's join keeps the run's note and the build's own note, so the words stand twice.
    expect(new Set(lines(A))).toEqual(new Set([WALRUS]));
  });

  it('T2 a run makes no call while a typed build holds the page, and reads what was typed meanwhile', async () => {
    const one = chat(inA, WALRUS);
    const free = holdAnswers();
    const build = hippoRunAsync(['rules', 'build'], { cwd: inA, env: process.env });
    await called(1);
    say(one, OTTER);
    worker(one);
    const during = calls().length;
    free();
    expect((await build).status).toBe(0);
    expect(during).toBe(1);
    const before = calls().length;
    worker(one);
    const after = calls().slice(before);
    expect([after.length, after[0]?.includes(OTTER), after[0]?.includes(`[1] ${WALRUS}`)]).toEqual([1, true, false]);
  });

  it('T7 a message is read when a newer one and a typed build come before its line in the file', () => {
    const one = chat(inA);
    const early = next();
    say(one, WALRUS);
    rules('build');
    say(one, OTTER, early);
    const before = calls().length;
    worker(one);
    const after = calls().slice(before);
    expect([after.length, after[0]?.includes(`[1] ${OTTER}`), after[0]?.includes('[2]')]).toEqual([1, true, false]);
  });
});

const NO_PLAN_PAYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'];

describe('who pays', () => {
  it('T3 the question who pays and the call read the same settings in the same folder', () => {
    worker(chat(inA, WALRUS));
    const seen = starts().map((s) => [s.argv.includes('-p'), s.argv[s.argv.indexOf('--setting-sources') + 1], s.cwd]);
    expect(new Set(seen.map(([, source, cwd]) => `${source} ${cwd}`))).toEqual(new Set([`project ${global}`]));
    expect(new Set(seen.map(([isCall]) => isCall))).toEqual(new Set([true, false]));
  });

  it.each<[string, () => void]>([
    ...NO_PLAN_PAYS.map((name): [string, () => void] => [name, () => void vi.stubEnv(name, '1')]),
    ['a login that names no plan', (): void => answerWith({ auth: login({ ...PLAN, subscriptionType: 'ultra' }) })],
  ])('T3 makes no call for a chat that waits, with %s', (_name, arrange) => {
    const waits = chat(inA, WALRUS);
    mark(waits.id, waits.file);
    arrange();
    worker(chat(inA, OTTER));
    expect([calls(), auto().read]).toEqual([[], undefined]);
    expect(auto().stopped?.why).toMatch(/plan/);
  });

  it.each(NO_PLAN_PAYS)('T3 leaves no mark for a chat that %s pays for, so no later run reads it', (name) => {
    vi.stubEnv(name, '1');
    worker(chat(inA, WALRUS));
    expect([marks(), calls()]).toEqual([[], []]);
    vi.stubEnv(name, '');
    worker(chat(inA, OTTER));
    expect([calls().length, holding(WALRUS), holding(OTTER)]).toEqual([1, 0, 1]);
  });

  const config = (value: JsonObject) => (): void =>
    fs.writeFileSync(path.join(global, 'config.json'), JSON.stringify(value));

  it.each([
    ['capture.userMessages is false', config({ capture: { userMessages: false } })],
    ['pinnedInject is off', config({ pinnedInject: { enabled: false } })],
    ['the global store is shared', config({ sharedStore: true })],
    ['hippo is read-only', (): void => void vi.stubEnv('HIPPO_READ_ONLY', '1')],
    ['another tenant', (): void => void vi.stubEnv('HIPPO_TENANT', 'other')],
    ['automatic is off', (): void => seed('off')],
    ['300 calls were made today', (): void => seed({ calls: { day: DAY, n: 300 } })],
    ['no plan pays', (): void => answerWith({ auth: login({ loggedIn: false }) })],
  ])('T4 opens no chat file and makes no call when %s', (_name, arrange) => {
    arrange();
    ghost();
    const one = chat(inA, WALRUS);
    hippoRun(workerArgs(one, 'full'), { cwd: inA, env: process.env });
    expect([calls(), marks().includes('ghost.unread')]).toEqual([[], true]);
  });

  // No message waits here, so no call is tried: only the ask at the start keeps the missing file's mark.
  it('T4 asks before it opens a chat file', () => {
    seed({ calls: { day: DAY, n: 300 } });
    ghost();
    hippoRun(workerArgs(chat(inA), 'full'), { cwd: inA, env: process.env });
    expect(marks().includes('ghost.unread')).toBe(true);
  });
});

describe('what counts as read', () => {
  it('T8 a forked chat makes no call for a copied message and brings no dropped line back', () => {
    const one = chat(inA, WALRUS);
    worker(one);
    rules('drop', String(onDisk().pages[A].page!.lines[0].n));
    const fork = chat(inA);
    fs.copyFileSync(one.file, fork.file);
    const before = calls().length;
    worker(fork);
    expect([calls().length - before, lines(A)]).toEqual([0, []]);
  });

  it('T9 a message that fails each time counts as read after three calls, and the other project goes on', () => {
    const one = chat(inA, WALRUS);
    mark(one.id, one.file);
    answerWith({ garbleOn: 'walrus' });
    worker(chat(inB, HERON));
    expect([holding('walrus'), holding('heron'), auto().read?.length, lines(B)]).toEqual([3, 1, 2, [HERON]]);
  });

  it('T15 two written forms of one time are one time', () => {
    seed({ read: [`${DAY}T10:01:00+00:00`] });
    worker(chat(inA, WALRUS));
    expect(calls()).toEqual([]);
  });

  it('T31 times older than 30 days leave the list, and their messages are not read again', () => {
    const old = '2026-11-05T10:00:00.000Z';
    const older = '2026-11-08T10:00:00.000Z';
    seed({ since: '2026-11-01T00:00:00.000Z', read: [old] });
    const one = chat(inA);
    say(one, WALRUS, old);
    say(one, HERON, older);
    const at = say(one, OTTER);
    worker(one);
    expect([holding('walrus'), holding('heron'), holding('otter')]).toEqual([0, 0, 1]);
    expect([auto().since, auto().read]).toEqual(['2026-11-10T12:00:00.000Z', [at]]);
  });
});

describe('the marks', () => {
  it('T16 keeps the mark of a chat file that cannot be read, drops a gone one and reads the rest', () => {
    const broken = path.join(dir, 'broken.jsonl');
    fs.mkdirSync(broken);
    mark('broken', broken, SINCE);
    ghost();
    vi.stubEnv('HIPPO_LOG', 'debug');
    const log = worker(chat(inA, WALRUS));
    expect([marks(), markAt('broken.unread'), lines(A)]).toEqual([['broken.unread'], NOW, [WALRUS]]);
    expect(log).toContain('1 chat files cannot be read');
  });

  it('T17 a chat that goes on during a run leaves a new mark, and the next run reads the message', async () => {
    const one = chat(inA, WALRUS);
    const free = holdAnswers();
    const run = inBackground(one);
    await called(1);
    say(one, OTTER);
    worker(one, 'notes');
    const during = marks();
    free();
    await run;
    expect(during).toEqual([`${one.id}.unread`, `${one.id}.unread.taken`]);
    worker(one);
    expect([holding(`[1] ${OTTER}`), lines(A)]).toEqual([1, [OTTER, WALRUS]]);
    expect(marks()).toEqual([]);
  });

  it('T30 a call that fails stops the run, and the message is read at the next try', () => {
    const one = chat(inA, WALRUS);
    answerWith({ failOn: 'walrus' });
    mark(one.id, one.file, SINCE);
    worker(one);
    expect([markAt(`${one.id}.unread`), auto().read]).toEqual([NOW, undefined]);
    expect(auto().stopped?.why).toContain('please log in');
    answerWith();
    worker(one);
    expect([lines(A), auto().stopped, marks()]).toEqual([[WALRUS], undefined, []]);
  });

  it('a run that finds nothing new also ends the word of the last stop', () => {
    seed({ stopped: { at: NOW, why: 'please log in' } });
    worker(chat(inA));
    expect([auto().stopped, marks()]).toEqual([undefined, []]);
  });

  it('T33 runs 10 minutes after the first unread reply, or when a chat ends', () => {
    const one = chat(inA, WALRUS);
    worker(one, 'notes');
    vi.stubEnv('HIPPO_FAKE_NOW', `${DAY}T12:09:00.000Z`);
    mark('ghost', path.join(dir, 'gone.jsonl'), `${DAY}T12:09:00.000Z`);
    worker(one, 'notes');
    expect([starts(), markAt(`${one.id}.unread`), marks().length]).toEqual([[], NOW, 2]);
    vi.stubEnv('HIPPO_FAKE_NOW', `${DAY}T12:10:00.000Z`);
    worker(one, 'notes');
    expect([calls().length, marks()]).toEqual([1, []]);
    worker(chat(inA, OTTER));
    expect(calls().length).toBe(2);
  });

  it('T33 asks about 21 messages in two calls', () => {
    worker(chat(inA, ...Array.from({ length: 21 }, (_, i) => `Always keep rule number ${i + 1}`)));
    expect([calls().length, auto().read?.length, auto().calls]).toEqual([2, 21, { day: DAY, n: 2 }]);
  });

  it('T37 the worker of the chat end reads the chat alone when no reply worker ran', () => {
    worker(chat(inA, WALRUS, OTTER));
    expect([holding(WALRUS), holding(OTTER), calls().length, auto().read?.length]).toEqual([1, 1, 1, 2]);
  });

  it('T38 reads a chat that a dead run had taken', () => {
    const one = chat(inA, WALRUS);
    mark(one.id, one.file, SINCE, '.unread.taken');
    worker(chat(inB, HERON));
    expect([lines(A), marks()]).toEqual([[WALRUS], []]);
  });
});

describe('two runs and a command at the same time', () => {
  it('T11 chats that end during a run wait for it, and each message is in one call', async () => {
    const all = ['one', 'two', 'three', 'four'].map((n) => chat(inA, `Always keep rule ${n}`));
    const free = holdAnswers();
    const first = inBackground(all[0]);
    await called(1);
    const others = await Promise.all(all.slice(1).map(inBackground));
    const during = calls().length;
    free();
    await first;
    expect([during, others.map((r) => r.status)]).toEqual([1, [0, 0, 0]]);
    for (const n of ['one', 'two', 'three', 'four']) expect(holding(`keep rule ${n}`) > 0).toBe(true);
    expect([auto().read?.length, lines(A).length, marks()]).toEqual([4, 4, []]);
  });

  const TABS: [number, string] = [7, 'Use tabs.'];

  it.each([
    // The number in a message is the line's place in the question, here 1; 7 is its number in the book.
    ['rules off', (): string => rules('off'), 'Forget line 1', ['Use tabs.']],
    ['rules forget', (): string => rules('forget'), WALRUS, []],
    ['rules drop', (): string => rules('drop', '7'), 'Forget line 1', []],
    [
      'a read of the same message',
      (): void => seed({ read: [`${DAY}T10:01:00.000Z`] }, { [A]: paged(TABS) }),
      WALRUS,
      ['Use tabs.'],
    ],
  ])('T14 saves no answer over %s', async (_name, meanwhile, text, left) => {
    seed({}, { [A]: paged(TABS) });
    const one = chat(inA, text);
    const free = holdAnswers();
    const run = inBackground(one);
    await called(1);
    meanwhile();
    const before = fs.readFileSync(path.join(global, 'rule-pages.json'), 'utf8');
    free();
    await run;
    const book = onDisk();
    expect([lines(A), book.pages]).toEqual([left, JSON.parse(before).pages]);
    expect(switchedOn(book.auto)?.read).toEqual(JSON.parse(before).auto.read);
  });

  it.each([['off'], ['forget']])('T14 starts no next call after rules %s', async (word) => {
    const one = chat(inA, ...Array.from({ length: 21 }, (_, i) => `Always keep rule number ${i + 1}`));
    const free = holdAnswers();
    const run = inBackground(one);
    await called(1);
    rules(word);
    free();
    await run;
    expect(calls().length).toBe(1);
  });

  it('T26 the project folder can be renamed while a run works', async () => {
    const one = chat(inB, HERON);
    const free = holdAnswers();
    const run = inBackground(one);
    await called(1);
    let failed: unknown;
    try {
      fs.renameSync(inB, `${inB}-moved`);
    } catch (error) {
      failed = error;
    }
    free();
    await run;
    expect(failed).toBeUndefined();
  });

  it('T28 the save of a reply does not wait for a run', async () => {
    const one = chat(inA, WALRUS);
    const free = holdAnswers();
    const run = inBackground(one);
    await called(1);
    const cursor = path.join(sessions(), `${one.id}.cursor.json`);
    const read = (): string => (fs.existsSync(cursor) ? fs.readFileSync(cursor, 'utf8') : '');
    const before = read();
    say(one, OTTER);
    worker(one, 'notes');
    const during = read();
    free();
    await run;
    expect(during).not.toBe(before);
  });

  it('T27 a hook that cannot start its worker saves the chat, marks it and makes no call', () => {
    const one = chat(inA, WALRUS);
    const preload = path.join(dir, 'no-worker.mjs');
    fs.writeFileSync(
      preload,
      [
        "import cp from 'node:child_process';",
        "import { syncBuiltinESMExports } from 'node:module';",
        'const spawn = cp.spawn;',
        "cp.spawn = (cmd, args, ...rest) => { if (args?.includes?.('__session-end-worker')) throw new Error('no'); return spawn(cmd, args, ...rest); };",
        'syncBuiltinESMExports();',
      ].join('\n'),
    );
    vi.stubEnv('NODE_OPTIONS', `--import=${pathToFileURL(preload).href}`);
    const input = { session_id: one.id, transcript_path: one.file, cwd: inA, hook_event_name: 'SessionEnd' };
    const r = hippoRun(['session-end'], { cwd: inA, env: process.env, input: JSON.stringify(input) });
    expect([r.status, calls(), marks()]).toEqual([0, [], [`${one.id}.unread`]]);
  });
});

describe('one project in a call and on a page', () => {
  it('T19 changes the page of an earlier folder name, and gives a folder of the same name nothing', () => {
    const repo = (at: string): string => {
      fs.mkdirSync(path.join(at, '.git'), { recursive: true });
      fs.writeFileSync(path.join(at, '.git', 'config'), '');
      return at;
    };
    const early = repo(path.join(dir, 'early'));
    worker(chat(early, WALRUS));
    const [before] = Object.keys(onDisk().pages);
    const remote = '[remote "origin"]\n\turl = https://example.invalid/walrus/works.git\n';
    fs.writeFileSync(path.join(early, '.git', 'config'), remote);
    const below = path.join(early, 'src');
    fs.mkdirSync(below);
    worker(chat(below, OTTER));
    const [after, ...more] = Object.keys(onDisk().pages);
    expect([more, after === before, lines(after)]).toEqual([[], false, [OTTER, WALRUS]]);
    worker(chat(repo(path.join(dir, 'else', 'early')), HERON));
    const others = Object.keys(onDisk().pages).filter((key) => key !== after);
    expect(others.map(lines)).toEqual([[HERON]]);
  });

  it('T20 sends all lines of a long page, and removes a line that does not print', () => {
    const many = Array.from({ length: 150 }, (_, i): [number, string] => [
      i + 1,
      `Rule ${i + 1}: keep each report short, plain and free of words that add nothing to it.`,
    ]);
    seed({}, { [A]: paged(...many) });
    worker(chat(inA, 'Forget line 150'));
    expect(holding('Rule 150:')).toBe(1);
    expect([lines(A).length, lines(A).some((text) => text.startsWith('Rule 150:'))]).toEqual([149, false]);
  });

  it('T32 writes no word of the chat below the project folder', () => {
    const one = chat(inB, 'What I write in this session is confidential', 'Always call the quokka first');
    say(one, 'Always feed the quokka at noon', `${DAY}T11:00:00.000Z`);
    worker(one);
    expect(lines(B)).toContain('Always feed the quokka at noon');
    const files = fs.readdirSync(inB, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    const held = files.filter((f) =>
      /quokka|confidential/.test(fs.readFileSync(path.join(f.parentPath, f.name), 'utf8')),
    );
    expect(held).toEqual([]);
  });

  it('T34 sends three messages of two chats of one project in one call, oldest first', () => {
    const one = chat(inA, 'Always keep rule one');
    const two = chat(inA, 'Always keep rule two');
    say(one, 'Always keep rule three');
    mark(one.id, one.file);
    worker(two);
    const said = [...calls()[0].matchAll(/^\[\d\] .*rule (\w+)$/gm)].map((m) => m[1]);
    expect([calls().length, said]).toEqual([1, ['one', 'two', 'three']]);
  });

  it('T40 a rare word of one project is in no call and on no page of the other', () => {
    const one = chat(inA, 'Always call the quokka first');
    mark(one.id, one.file);
    worker(chat(inB, HERON));
    expect(calls().map((prompt) => [prompt.includes('quokka'), prompt.includes('heron')])).toEqual([
      [true, false],
      [false, true],
    ]);
    expect([lines(A), lines(B)]).toEqual([['Always call the quokka first'], [HERON]]);
  });
});

const TOMORROW = '2026-12-11T12:00:00.000Z';
/** An older hippo left its page. */
const leftOldPage = (): void => fs.writeFileSync(oldPagePath(global), JSON.stringify(paged([1, 'Old rule.'])));
/** The calls of a typed build, which asks no question of a run. */
const typedCalls = (): number => calls().filter((prompt) => !prompt.includes('\nNEW MESSAGES\n')).length;

describe('the first build after an update', () => {
  it('T22 builds one time as the typed command does, and then runs go on', () => {
    leftOldPage();
    worker(chat(inA, WALRUS));
    const built = typedCalls();
    expect([built > 0, calls().length]).toEqual([true, built]);
    expect([onDisk().builtAt, lines(A), auto().read?.length, auto().calls?.n]).toEqual([NOW, [WALRUS], 1, built]);
    const seen = starts().map((s) => `${s.argv[s.argv.indexOf('--setting-sources') + 1]} ${s.cwd}`);
    expect(new Set(seen)).toEqual(new Set([`project ${global}`]));
    vi.stubEnv('HIPPO_FAKE_NOW', TOMORROW);
    worker(chat(inA, OTTER));
    expect([typedCalls(), holding(OTTER), marks()]).toEqual([built, 1, []]);
  });

  it('a first build sends nothing older than 30 days, also from one long chat', () => {
    leftOldPage();
    const long = chat(inA);
    say(long, HERON, '2026-10-01T10:00:00.000Z');
    say(long, WALRUS, '2026-11-12T10:00:00.000Z');
    worker(long);
    expect([holding('heron'), lines(A)]).toEqual([0, [WALRUS]]);
  });

  it('T22 a first build that stops tries again the next day, not after the next reply', () => {
    leftOldPage();
    answerWith({ failOn: 'walrus' });
    const one = chat(inA, WALRUS);
    worker(one);
    expect([onDisk().builtAt, auto().read, marks()]).toEqual([null, undefined, [`${one.id}.unread`]]);
    expect(auto().stopped?.why).toContain('please log in');
    answerWith();
    const tried = typedCalls();
    worker(one);
    expect([typedCalls(), lines(A), onDisk().builtAt]).toEqual([tried, [WALRUS], null]);
    vi.stubEnv('HIPPO_FAKE_NOW', TOMORROW);
    worker(chat(inA, OTTER));
    expect([typedCalls() > tried, onDisk().builtAt]).toEqual([true, TOMORROW]);
  });

  it('T22 a first build saves nothing over a drop typed during its call', async () => {
    seed({}, { [A]: paged([7, 'Use tabs.']) });
    leftOldPage();
    const one = chat(inA, WALRUS);
    const free = holdAnswers();
    const run = inBackground(one);
    await called(1);
    rules('drop', '7');
    const dropped = onDisk().pages;
    free();
    await run;
    expect([onDisk().pages, onDisk().builtAt, calls().length]).toEqual([dropped, null, 1]);
    expect(auto().stopped?.why).toContain('changed');
  });
});

const pagesPath = (): string => path.join(global, 'rule-pages.json');
const neverSet = (): void => fs.rmSync(pagesPath());
const settings = (value: JsonObject): void => fs.writeFileSync(path.join(global, 'config.json'), JSON.stringify(value));

describe('a chat that no page may read', () => {
  /** Every way that reads chats: a run, the first build of the next day, and the typed build. */
  function readAllWays(): void {
    worker(chat(inA, OTTER));
    seed();
    leftOldPage();
    vi.stubEnv('HIPPO_FAKE_NOW', TOMORROW);
    worker(chat(inB, HERON));
    expect(onDisk().builtAt).toBe(TOMORROW);
    fs.rmSync(pagesPath());
    rules('build');
  }
  const saving = (root: string, on: boolean): void => {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ capture: { userMessages: on } }));
  };

  it.each<[string, (on: boolean) => void]>([
    ['while saving is off', (on) => saving(global, on)],
    ['while saving is off in its project', (on) => saving(path.join(inA, '.hippo'), on)],
    ['under another tenant', (on) => void vi.stubEnv('HIPPO_TENANT', on ? '' : 'other')],
  ])('never reads what was typed %s, also after the switch back', (_name, turn) => {
    turn(false);
    const one = chat(inA, WALRUS);
    worker(one, 'notes');
    turn(true);
    worker(one);
    readAllWays();
    expect([holding('walrus'), lines(A), lines(B)]).toEqual([0, [OTTER], [HERON]]);
  });

  it.each(['notes', 'full'] as const)('a private chat never gets on the page (%s save)', (close) => {
    const one = chat(inA, WALRUS);
    // The chat waits for a run already when the person asks.
    worker(one, 'notes');
    say(one, 'Keep this between us.');
    worker(one, close);
    worker(one);
    readAllWays();
    expect([holding('walrus'), lines(A), lines(B)]).toEqual([0, [OTTER], [HERON]]);
  });
});

describe('the first look', () => {
  it.each<[string, JsonObject, string]>([
    ['a Claude plan', PLAN, 'told-next'],
    ['a login with no plan name', { loggedIn: true, authMethod: 'claude.ai' }, 'ask-next'],
    ['no login', { loggedIn: false }, 'no-plan'],
  ])('T13 the end of a chat with %s writes the state', (_name, status, state) => {
    neverSet();
    answerWith({ auth: login(status) });
    worker(chat(inA, WALRUS));
    expect([onDisk().auto, calls(), marks()]).toEqual([state, [], []]);
  });

  it.each(NO_PLAN_PAYS)('T13 %s is no plan, with no start of claude', (name) => {
    neverSet();
    vi.stubEnv(name, '1');
    worker(chat(inA, WALRUS));
    expect([onDisk().auto, starts()]).toEqual(['no-plan', []]);
  });

  it.each<[string, () => void, 'full' | 'notes']>([
    ['at the end of a reply', (): void => {}, 'notes'],
    ['with capture.userMessages false', (): void => settings({ capture: { userMessages: false } }), 'full'],
    ['with pinnedInject off', (): void => settings({ pinnedInject: { enabled: false } }), 'full'],
    ['with a shared global store', (): void => settings({ sharedStore: true }), 'full'],
    ['for another tenant', (): void => void vi.stubEnv('HIPPO_TENANT', 'other'), 'full'],
    ['when read-only', (): void => void vi.stubEnv('HIPPO_READ_ONLY', '1'), 'full'],
  ])('T13 does not look %s', (_name, arrange, close) => {
    neverSet();
    arrange();
    const one = chat(inA, WALRUS);
    hippoRun(workerArgs(one, close), { cwd: inA, env: process.env });
    expect([fs.existsSync(pagesPath()), starts()]).toEqual([false, []]);
  });

  it('T13 does not look once the person said off', () => {
    seed('off');
    worker(chat(inA, WALRUS));
    expect([onDisk().auto, starts()]).toEqual(['off', []]);
  });

  it('T13 with no plan each chat end looks again and writes one time', () => {
    neverSet();
    answerWith({ auth: login({ loggedIn: false }) });
    worker(chat(inA, WALRUS));
    const written = fs.statSync(pagesPath(), { bigint: true }).mtimeNs;
    worker(chat(inA, OTTER));
    expect([fs.statSync(pagesPath(), { bigint: true }).mtimeNs, starts().length]).toEqual([written, 2]);
    answerWith();
    worker(chat(inA, HERON));
    expect(onDisk().auto).toBe('told-next');
  });

  it('T13 leaves the `rules off` that was typed while it asked who pays', async () => {
    neverSet();
    const waitFile = path.join(dir, 'free');
    answerWith({ auth: { ...login(PLAN), waitFile } });
    const looking = inBackground(chat(inA, WALRUS));
    await waitFor(() => starts().length > 0, { what: 'the question who pays', timeoutMs: 20_000 });
    rules('off');
    fs.writeFileSync(waitFile, '');
    await looking;
    expect(onDisk().auto).toBe('off');
  });
});

const TOLD =
  'hippo now builds your rule page by itself after a chat, from what you type. ' +
  'It uses a few small Sonnet calls on your Claude plan. Stop it: hippo rules off';

describe('the whole way of a person, through the hooks', () => {
  const hook = (args: string[], c: Chat, event: JsonObject): string => {
    const input = JSON.stringify({ session_id: c.id, transcript_path: c.file, cwd: c.cwd, ...event });
    const r = hippoRun(args, { cwd: c.cwd, env: process.env, input });
    expect([args, r.status]).toEqual([args, 0]);
    return r.stdout;
  };
  const start = (c: Chat): string | undefined => {
    const out = hook(['session-rules'], c, { hook_event_name: 'SessionStart', source: 'startup' });
    return out === '' ? undefined : JSON.parse(out).systemMessage;
  };
  const reply = (c: Chat): string =>
    hook(['session-end', '--turn', '--runtime', 'claude-code'], c, { hook_event_name: 'Stop' });
  const end = (c: Chat): string =>
    hook(['session-end', '--runtime', 'claude-code'], c, { hook_event_name: 'SessionEnd', reason: 'other' });
  const until = (what: string, check: () => boolean): Promise<void> =>
    waitFor(check, { what, timeoutMs: 30_000, retryOnThrow: true });

  it.each<[string, boolean, string, string[]]>([
    ['with an old page', true, `${TOLD} The first time it reads your last 30 days and uses more.`, [WALRUS, OTTER]],
    ['who never had a page', false, TOLD, [OTTER]],
  ])('T21 a person %s types no command and gets a page', async (_name, old, told, page) => {
    neverSet();
    if (old) leftOldPage();
    vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'cli');

    const first = chat(inA, WALRUS);
    expect(start(first)).toBeUndefined();
    end(first);
    await until('the first look', () => onDisk().auto === 'told-next');

    const second = chat(inA);
    expect(start(second)).toBe(told);
    say(second, OTTER, `${DAY}T12:01:00.000Z`);
    vi.stubEnv('HIPPO_FAKE_NOW', `${DAY}T12:02:00.000Z`);
    reply(second);
    const saved = path.join(sessions(), `${second.id}.cursor.json`);
    await until('the save of the first reply', () => fs.existsSync(saved) && marks().length === 1);
    expect(calls()).toEqual([]);

    vi.stubEnv('HIPPO_FAKE_NOW', `${DAY}T12:12:00.000Z`);
    reply(second);
    await until('the page', () => marks().length === 0 && lines(A).length === page.length);
    expect(lines(A)).toEqual(page);
    expect([holding(WALRUS) > 0, typedCalls() > 0]).toEqual([old, old]);
    expect(start(chat(inA))).toBeUndefined();
  });
});

describe('hippo init', () => {
  const init = (): void => {
    vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '');
    const r = hippoRun(['init', '--no-schedule', '--no-learn', '--no-embeddings'], { cwd: inA, env: process.env });
    expect([r.status, r.status === 0 ? '' : r.stderr]).toEqual([0, '']);
  };

  it('looks who pays, so the first chat tells the person and its own messages count', () => {
    neverSet();
    init();
    expect([onDisk().auto, calls()]).toEqual(['told-next', []]);
    vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'cli');
    const r = hippoRun(['session-rules'], { cwd: inA, env: process.env, input: '{}' });
    expect(JSON.parse(r.stdout).systemMessage).toBe(TOLD);
    const first = chat(inA);
    say(first, WALRUS, `${DAY}T12:01:00.000Z`);
    vi.stubEnv('HIPPO_FAKE_NOW', `${DAY}T12:02:00.000Z`);
    worker(first);
    expect(lines(A)).toEqual([WALRUS]);
  });

  it('leaves a switch that is set as it is', () => {
    seed('off');
    init();
    expect([onDisk().auto, starts()]).toEqual(['off', []]);
  });
});

describe('the wait for the lock of the page', () => {
  const heldUntilWait = (): void => pageLockHeldUntilWait(global, dir);

  it.each([[['drop', '7']], [['on']], [['off']], [['forget']]])('T24 rules %j waits, then works', (words) => {
    seed({}, { [A]: paged([7, 'Use tabs.']) });
    heldUntilWait();
    rules(...words);
  });

  it('T24 a run waits, so a paid answer is not lost', () => {
    heldUntilWait();
    worker(chat(inA, WALRUS));
    expect(lines(A)).toEqual([WALRUS]);
  });

  it('T24 a chat start does not wait', () => {
    writeRuleBook(global, { version: 2, pages: {}, nextLine: 1, readTo: null, builtAt: null, auto: 'told-next' });
    vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'cli');
    heldUntilWait();
    const input = JSON.stringify({ session_id: 's1', hook_event_name: 'SessionStart' });
    const r = hippoRun(['session-rules'], { cwd: inA, env: process.env, input });
    expect([r.status, r.stdout.includes('systemMessage'), onDisk().auto]).toEqual([0, true, 'told-next']);
  });

  it('T24 hippo rules build does not wait', () => {
    heldUntilWait();
    const r = hippoRun(['rules', 'build'], { cwd: inA, env: process.env });
    expect([r.status, r.stderr.includes('A build runs now'), calls()]).toEqual([1, true, []]);
  });
});
