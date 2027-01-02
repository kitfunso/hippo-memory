// A run that joins a full rule page: the real session-end worker, a fake `claude` that answers from its own
// prompt, and a clock that the test moves.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { switchedOn, type RuleBook } from '../../src/domain/rule-page/book.js';
import type { RulePage } from '../../src/domain/rule-page/page.js';
import { readRuleBook, writeRuleBook } from '../../src/infra/rule-page-file.js';
import { fakeClaudeAnswers, fakeClaudeOnPath, type FakeAnswer } from '../_helpers/fake-claude.js';
import { makeRoot } from '../_helpers/make-root.js';
import { hippoRun, hippoRunAsync } from '../_helpers/spawn-hippo.js';
import { waitFor } from '../_helpers/wait-for.js';

const DAY = '2026-12-10';
const NOW = `${DAY}T12:00:00.000Z`;
const TOMORROW = '2026-12-11T12:00:00.000Z';
const SINCE = `${DAY}T09:00:00.000Z`;
const A = 'walrus-works';
const OTTER = 'Always write the otter dates in full';
const SHORT = 'Always write dates in full';
const LONG = Array.from(
  { length: 120 },
  (_, i) => `Always keep rule number ${i + 1} short and plain in every weekly report of the walrus works team`,
);

let dir: string;
let global: string;
let inA: string;
let home: string;
let record: string;
let chats = 0;
let minute = 0;

const login: FakeAnswer = {
  stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' }),
};
const answerWith = (extra: FakeAnswer = {}): void => fakeClaudeAnswers(dir, { echo: true, auth: login, ...extra });

beforeEach(() => {
  minute = 0;
  dir = fs.realpathSync(makeRoot('full', { init: false }));
  home = path.join(dir, 'home');
  fs.mkdirSync(home);
  global = fs.realpathSync(makeRoot('full-global'));
  inA = path.join(dir, 'a');
  fs.mkdirSync(path.join(inA, '.git'), { recursive: true });
  fs.writeFileSync(path.join(inA, '.hippo-project.json'), JSON.stringify({ id: A }));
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
});

afterEach(() => vi.unstubAllEnvs());

/** A page of one project where each line has a note with its words. */
function seed(texts: readonly string[] = [...LONG, SHORT], joinTry?: RulePage['joinTry']): void {
  const page: RulePage = {
    ...(joinTry && { joinTry }),
    version: 1,
    readTo: null,
    nextId: texts.length + 1,
    notes: texts.map((text, i) => ({ id: i + 1, rule: text, applies: 'always', at: SINCE, project: A, quote: text })),
    page: {
      builtAt: SINCE,
      joinedTo: null,
      lines: texts.map((text, i) => ({ n: i + 1, text, project: null, from: [i + 1] })),
    },
    dropped: [],
  };
  const book: RuleBook = {
    version: 2,
    pages: { [A]: page },
    nextLine: 500,
    readTo: null,
    builtAt: null,
    auto: { since: SINCE },
  };
  writeRuleBook(global, book);
}

function onDisk(): RuleBook {
  const file = readRuleBook(global);
  if (file.kind !== 'book') throw new Error(`no page on file: ${file.kind}`);
  return file.book;
}

const page = (): RulePage => onDisk().pages[A];

interface Chat {
  readonly id: string;
  readonly file: string;
}

function chat(...texts: string[]): Chat {
  const id = `chat-${++chats}`;
  const folder = path.join(home, '.claude', 'projects', 'p');
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${id}.jsonl`);
  const rows = texts.map((content) => {
    const timestamp = new Date(Date.parse(`${DAY}T10:00:00.000Z`) + ++minute * 60_000).toISOString();
    const row = { type: 'user', timestamp, sessionId: id, cwd: inA, message: { role: 'user', content } };
    return `${JSON.stringify(row)}\n`;
  });
  fs.writeFileSync(file, rows.join(''));
  return { id, file };
}

const workerArgs = ({ id, file }: Chat): string[] => {
  const named = ['--transcript', file, '--session-id', id, '--runtime', 'claude-code'];
  return ['__session-end-worker', ...named, '--close', 'full'];
};

function worker(c: Chat): void {
  const r = hippoRun(workerArgs(c), { cwd: inA, env: process.env });
  expect([r.status, r.status === 0 ? '' : r.stderr]).toEqual([0, '']);
}

const hippo = (args: string[], input?: string): string => {
  const r = hippoRun(args, { cwd: inA, env: process.env, input });
  expect([args, r.status, r.status === 0 ? '' : r.stderr]).toEqual([args, 0, '']);
  return r.stdout;
};

/** The prompt of each model call. */
const calls = (): string[] =>
  (fs.existsSync(record) ? fs.readFileSync(record, 'utf8').split('\n') : [])
    .filter((row) => row !== '')
    .map((row): { argv: string[]; stdin: string | null } => JSON.parse(row))
    .flatMap((s) => (s.argv.includes('-p') ? [String(s.stdin)] : []));

const joins = (): number => calls().filter((prompt) => prompt.includes('notes about how one user')).length;
const checks = (): number => calls().filter((prompt) => prompt.startsWith("Below is one user's page")).length;

const unread = (): string[] => {
  const folder = path.join(home, '.hippo', 'sessions');
  return fs.existsSync(folder) ? fs.readdirSync(folder).filter((name) => name.includes('.unread')) : [];
};

describe('a run on a full page', () => {
  it('joins it and then shows each line at the session start, with all notes kept', () => {
    seed();
    answerWith({ join: { short: true } });
    worker(chat(OTTER));
    const { lines } = page().page!;
    const shown = hippo(['session-rules'], JSON.stringify({ session_id: 's1', hook_event_name: 'SessionStart' }));
    expect(lines).toHaveLength(122);
    expect(lines.filter((line) => !shown.includes(line.text))).toEqual([]);
    expect(shown).not.toContain('more line');
    expect(page().notes).toHaveLength(122);
    expect(lines.find((line) => line.text === SHORT)?.n).toBe(121);
    expect([joins(), page().joinTry]).toEqual([1, { nextId: 123 }]);
  });

  it('joins a page that stays full again after 10 new notes, and not after 9', () => {
    seed();
    worker(chat(OTTER));
    expect([joins(), page().joinTry]).toEqual([1, { nextId: 123 }]);
    worker(chat(...Array.from({ length: 9 }, (_, i) => `Always feed heron number ${i + 1} at noon`)));
    expect([joins(), page().nextId]).toEqual([1, 132]);
    worker(chat('Always count the quokkas twice'));
    expect([joins(), page().joinTry]).toEqual([2, { nextId: 133 }]);
  });

  it.each<[string, FakeAnswer, string]>([
    ['a call that fails', { exit: 1, stderr: 'please log in' }, 'please log in'],
    ['a check that answers for no note', { mute: true }, 'with no line'],
  ])('keeps the page and the read messages after %s, and says why', (_name, join, why) => {
    seed();
    answerWith({ join });
    worker(chat(OTTER));
    // The run's own line is on the page, and the join saved nothing over it.
    const lines = page().page?.lines;
    expect([lines?.length, lines?.[0].text, page().joinTry]).toEqual([122, OTTER, { nextId: 123, day: DAY }]);
    expect([joins(), unread(), switchedOn(onDisk().auto)?.read?.length]).toEqual([1, [], 1]);
    expect(hippo(['rules'])).toContain(why);
  });

  it('tries a failed join no more at the next chat of that day', () => {
    seed();
    answerWith({ join: { exit: 1, stderr: 'please log in' } });
    worker(chat(OTTER));
    worker(chat('Always count the quokkas twice'));
    expect(joins()).toBe(1);
  });

  it('tries a failed join again the next day', () => {
    seed(undefined, { nextId: 122, day: DAY });
    vi.stubEnv('HIPPO_FAKE_NOW', TOMORROW);
    worker(chat(OTTER));
    expect([joins(), page().joinTry]).toEqual([1, { nextId: 123 }]);
  });

  it('makes no join call for a page that is not full', () => {
    seed([SHORT]);
    worker(chat(OTTER));
    expect([calls().length, joins(), page().joinTry]).toEqual([1, 0, undefined]);
  });
});

type Meanwhile = [string, () => void];
const DROP: Meanwhile = ['rules drop', () => void hippo(['rules', 'drop', '1'])];
const OFF: Meanwhile = ['rules off', () => void hippo(['rules', 'off'])];

/** Starts a run on a full page and holds its join call; `free` lets the held call answer. */
async function held() {
  const waitFile = path.join(dir, 'free-join');
  seed();
  answerWith({ join: { waitFile } });
  const run = hippoRunAsync(workerArgs(chat(OTTER)), { cwd: inA, env: process.env });
  await waitFor(() => joins() === 1, { what: 'the join call', timeoutMs: 20_000 });
  return { run, free: (): void => fs.writeFileSync(waitFile, '') };
}

describe('what comes during a join wins', () => {
  it.each<Meanwhile>([
    DROP,
    OFF,
    ['rules forget', () => void hippo(['rules', 'forget'])],
    [
      'a typed build',
      () => {
        answerWith();
        hippo(['rules', 'build']);
      },
    ],
  ])('%s during the join call: nothing is saved and no check is paid for', async (_name, meanwhile) => {
    const { run, free } = await held();
    meanwhile();
    const [pages, made] = [onDisk().pages, calls().length];
    free();
    await run;
    expect([onDisk().pages, calls().length]).toEqual([pages, made]);
  });

  it.each<Meanwhile>([DROP, OFF])('%s during the check call: nothing is saved', async (_name, meanwhile) => {
    const { run, free } = await held();
    const waitFile = path.join(dir, 'free-check');
    // The check starts after the join, so it reads this answer and waits on its own file.
    answerWith({ join: { waitFile } });
    free();
    await waitFor(() => checks() === 1, { what: 'the check call', timeoutMs: 20_000 });
    meanwhile();
    const pages = onDisk().pages;
    fs.writeFileSync(waitFile, '');
    await run;
    expect(onDisk().pages).toEqual(pages);
  });
});
