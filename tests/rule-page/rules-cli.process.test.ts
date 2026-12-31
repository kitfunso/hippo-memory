// `hippo rules` and the page at session start, against a throwaway home and a fake `claude`.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { USER_RULE_TAG } from '../../src/api/context/user-rule.js';
import type { JsonObject, JsonValue } from '../../src/base/util/json.js';
import { estimateTokens } from '../../src/base/util/token-text.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import type { RuleBook } from '../../src/domain/rule-page/book.js';
import { joinMark, type Line, type RulePage } from '../../src/domain/rule-page/page.js';
import { readRuleBook, rulePagePath, writeRuleBook } from '../../src/infra/rule-page-file.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { fakeClaudeAnswers, fakeClaudeOnPath, noClaudeOnPath, type FakeAnswer } from '../_helpers/fake-claude.js';
import { makeRoot } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { hippoRun, hippoRunAsync } from '../_helpers/spawn-hippo.js';
import { initTestStore } from '../_helpers/store-template.js';
import { waitFor } from '../_helpers/wait-for.js';

const DAY_MS = 86_400_000;
const BUILT = '2026-12-05T12:00:00.000Z';
const READ_TO = '2026-12-02T10:00:00.000Z';

let dir: string;
let home: string;
let global: string;
let bare: string;
let record: string;

beforeEach(() => {
  dir = fs.realpathSync(makeRoot('rules-cli', { init: false }));
  home = path.join(dir, 'home');
  global = makeRoot('rules-global');
  bare = path.join(dir, 'bare');
  // A git folder with no store and an id: a project with a name, which a typed rule can carry.
  for (const folder of [home, path.join(bare, '.git')]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(bare, '.hippo-project.json'), JSON.stringify({ id: 'bare' }));
  record = fakeClaudeOnPath(dir);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(home, '.claude'));
  vi.stubEnv('HIPPO_HOME', global);
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  answerWith();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const { writeEntry } = sessionPerTest();

const claudeSays = (result: JsonValue) => ({
  stdout: JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(result) }),
});

const note = (quote: string) => ({ rule: `Rule: ${quote}`, applies: 'always', date: '2026-12-01', quote });
const FIRST = 'Give the answer in the first sentence.';
const SECOND = 'Use short words.';

function answerWith(extra: FakeAnswer = {}): void {
  fakeClaudeAnswers(dir, {
    ...claudeSays([note('answer first please'), note('short words please')]),
    join: claudeSays([
      { rule: FIRST, from: [1], project: null },
      { rule: SECOND, from: [2], project: null },
    ]),
    ...extra,
  });
}

const starts = (): number => (fs.existsSync(record) ? fs.readFileSync(record, 'utf8').split('\n').length - 1 : 0);

function session(name: string, texts: readonly string[], day = '2026-12-01', cwd = bare): void {
  const folder = path.join(home, '.claude', 'projects', 'p');
  fs.mkdirSync(folder, { recursive: true });
  const lines = texts.map((content, i) =>
    JSON.stringify({
      type: 'user',
      timestamp: `${day}T10:${String(i).padStart(2, '0')}:00.000Z`,
      sessionId: name,
      cwd,
      message: { role: 'user', content },
    }),
  );
  fs.writeFileSync(path.join(folder, `${name}.jsonl`), `${lines.join('\n')}\n`);
}

const typed = (): void => session('s1', ['answer first please', 'short words please']);

const line = (n: number, text: string, project: string | null = null): Line => ({
  n,
  text,
  project,
  from: [n],
});

const TWO = [line(1, FIRST), line(2, SECOND)];

function pageOf(lines: readonly Line[] = TWO, over: Partial<RulePage> = {}): RulePage {
  return {
    version: 1,
    readTo: READ_TO,
    nextId: 9,
    notes: [],
    page: { builtAt: BUILT, joinedTo: READ_TO, lines },
    dropped: [],
    ...over,
  };
}

// The page of the project `bare`, where each command of this file runs.
const bookWith = (page: RulePage, key = 'bare'): RuleBook => ({
  version: 2,
  pages: { [key]: page },
  nextLine: 100,
  readTo: page.readTo,
});

const seed = (lines?: readonly Line[], over?: Partial<RulePage>): void =>
  writeRuleBook(global, bookWith(pageOf(lines, over)));

const bytes = (): string | null =>
  fs.existsSync(rulePagePath(global)) ? fs.readFileSync(rulePagePath(global), 'utf8') : null;

function onDisk(): RuleBook {
  const file = readRuleBook(global);
  if (file.kind !== 'book') throw new Error(`no page on file: ${file.kind}`);
  return file.book;
}

function onFile(key = 'bare'): RulePage {
  const page = onDisk().pages[key];
  if (page === undefined) throw new Error(`no page of ${key}`);
  return page;
}

const configText = (root: string, text: string): void => {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'config.json'), text);
};
const config = (root: string, value: JsonObject): void => configText(root, JSON.stringify(value));

const rules = (...args: string[]) => runCliAs(['rules', ...args], { cwd: bare });

async function ok(...args: string[]): Promise<string> {
  const r = await rules(...args);
  expect(r.stderr).toBe('');
  expect(r.status).toBe(0);
  return r.stdout;
}

describe('hippo rules', () => {
  it('builds, shows, drops, keeps the dropped line out of the next build, and forgets', async () => {
    typed();
    const built = await ok('build');
    expect(built).toContain('Looking through your Claude Code sessions.\n2 messages from 1 project since 1 Dec.');
    expect(built).toContain('Runs on your Claude plan or key, as Claude Code is set up.');
    expect(built).toContain('--dry-run');
    expect(built).toMatch(/Your rules {4}2 lines, \d+ tokens\n {2}1 {2}Give the answer/);
    expect(built).toContain('Wrong line? hippo rules drop 2');
    expect(built).toContain('run hippo hook install claude-code');
    expect(built).not.toContain('New sessions start with this page.');
    expect(starts()).toBe(3);

    expect(await ok()).toContain(`  1  ${FIRST}\n  2  ${SECOND}`);
    expect(await ok('drop', '2')).toBe(`Removed: ${SECOND}\n`);
    expect(await ok()).not.toContain(SECOND);
    expect(starts()).toBe(3);

    session('s2', ['answer first please'], '2026-12-03');
    const again = await ok('build');
    expect(again).toContain('1 message from 1 project since 3 Dec.');
    expect(starts()).toBe(6);
    expect(onFile().page?.lines.map((l) => l.text)).toEqual([FIRST]);

    expect(await ok('forget')).toBe('Deleted the page and its notes.\n');
    expect(bytes()).toBeNull();
    expect(await ok()).toBe('No page yet: hippo rules build\n');
    expect(starts()).toBe(6);
  });

  it('says who pays when an API key is set, never prints it, and a dry run writes and calls nothing', async () => {
    typed();
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-not-to-be-printed');
    vi.stubEnv('HIPPO_READ_ONLY', '1');
    const out = await ok('build', '--dry-run');
    expect(out).toContain('About 3 calls');
    expect(out).toContain('ANTHROPIC_API_KEY is set: that key pays.');
    expect(out).not.toContain('not-to-be-printed');
    expect([starts(), bytes(), fs.existsSync(`${rulePagePath(global)}.lock`)]).toEqual([0, null, false]);
  });

  it.each([[['forget', '3']], [['drop']], [['drop', 'abc']], [['drop', '1', '2']], [['build', 'now']], [['nonsense']]])(
    'refuses the words %j and leaves the file',
    async (words) => {
      seed();
      const before = bytes();
      const r = await rules(...words);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('Usage: hippo rules');
      expect(r.stderr.includes('hippo rules drop 3')).toBe(words[1] === '3');
      expect(bytes()).toBe(before);
    },
  );

  it.each([
    [['drop', '1', '--dry-run']],
    [['forget', '--dry-run']],
    [['drop', '1', '--deleted-folders']],
    [['forget', '--deleted-folders']],
    [['--deleted-folders']],
  ])('refuses %j and deletes nothing', async (words) => {
    seed();
    const before = bytes();
    const r = await rules(...words);
    expect(r.status).toBe(2);
    expect(bytes()).toBe(before);
  });

  const shared = (): void => config(global, { sharedStore: true });
  const broken = (): void => configText(global, '{ broken');
  const tenant = (): void => void vi.stubEnv('HIPPO_TENANT', 'other');
  const readOnly = (): void => void vi.stubEnv('HIPPO_READ_ONLY', '1');
  const noSaving = (): void => config(global, { capture: { userMessages: false } });
  const rulesOff = (): void => config(global, { pinnedInject: { enabled: false } });
  const garbage = (): void => fs.writeFileSync(rulePagePath(global), 'not json');
  const later = (): void =>
    fs.writeFileSync(rulePagePath(global), JSON.stringify({ ...bookWith(pageOf()), version: 3 }));
  const noDate = (): void => seed(TWO, { page: { builtAt: 'yesterday', joinedTo: READ_TO, lines: TWO } });
  const badMark = (): void => seed(TWO, { deletedReadTo: 'yesterday' });
  const lockBroken = (): void => void fs.mkdirSync(`${rulePagePath(global)}.lock`);

  it.each([
    ['another tenant', tenant, [['build'], ['drop', '1'], []], 'default tenant'],
    ['a shared global store', shared, [['build'], ['drop', '1'], []], 'global store is shared'],
    ['broken global settings', broken, [['build'], ['drop', '1'], []], 'could not be loaded'],
    ['a file that is not JSON', garbage, [['build'], ['drop', '1'], []], 'hippo rules forget'],
    ['a file of a later version', later, [['build'], ['drop', '1'], []], 'hippo rules forget'],
    ['a build time that is no date', noDate, [['build'], ['drop', '1'], []], 'hippo rules forget'],
    ['read-only', readOnly, [['build'], ['drop', '1'], ['forget']], 'read-only'],
    ['saving is off', noSaving, [['build'], ['build', '--dry-run']], 'hippo rules forget deletes it'],
    ['rules are off', rulesOff, [['build']], 'pinnedInject.enabled is false'],
    ['no claude', noClaudeOnPath, [['build']], 'install Claude Code'],
    ['a mark of deleted folders that is no date', badMark, [['build'], ['drop', '1'], []], 'hippo rules forget'],
    ['a lock that cannot be used', lockBroken, [['build'], ['drop', '1'], ['forget']], 'rule-page.json.lock'],
  ])('refuses with %s, calls nothing and writes nothing', async (_name, arrange, runs, says) => {
    typed();
    seed();
    arrange();
    const before = bytes();
    for (const words of runs) {
      const r = await rules(...words);
      expect([words, r.status]).toEqual([words, 1]);
      expect(r.stderr).toContain(says);
    }
    expect([starts(), bytes()]).toEqual([0, before]);
  });

  it.each([
    ['a shared global store', shared],
    ['broken global settings', broken],
    ['another tenant', tenant],
    ['an unreadable page file', garbage],
    ['rules off', rulesOff],
  ])('forgets with %s', async (_name, arrange) => {
    seed();
    arrange();
    expect(await ok('forget')).toBe('Deleted the page and its notes.\n');
    expect(bytes()).toBeNull();
  });

  const HEADER = 'Your rules    2 lines, made 5 Dec';
  it.each([
    ['a finished page', (): void => seed(), [HEADER], 'did not finish'],
    [
      'no join yet',
      (): void => seed([], { page: null }),
      ['The build did not finish: run hippo rules build again'],
      HEADER,
    ],
    [
      'a later build that stopped',
      (): void => seed(TWO, { readTo: BUILT }),
      [HEADER, 'The last build did not finish.'],
      'No lasting',
    ],
    ['no lines', (): void => seed([]), ['No lasting rules found.'], 'Your rules'],
  ])('shows %s', async (_name, arrange, has, lacks) => {
    arrange();
    const out = await ok();
    for (const text of has) expect(out).toContain(text);
    expect(out).not.toContain(lacks);
  });

  it('joins the notes of a build that stopped before its first join', async () => {
    const held = { id: 1, rule: 'Rule', applies: 'always', at: READ_TO, project: null, quote: 'answer first' };
    seed([], { page: null, notes: [held] });
    expect(await ok('build')).toContain(FIRST);
    expect(starts()).toBe(2);
    expect(onFile().page?.joinedTo).toBe(READ_TO);
  });

  it('refuses a number that is not on the page', async () => {
    seed();
    const before = bytes();
    const r = await rules('drop', '7');
    expect([r.status, r.stderr.includes('no line 7'), bytes()]).toEqual([1, true, before]);
  });

  it('stops with the cause when claude fails, and keeps the old page', async () => {
    typed();
    seed(TWO, { readTo: '2026-11-01T00:00:00.000Z' });
    answerWith({ join: { stdout: '', stderr: 'please log in', exit: 1 } });
    const r = await rules('build');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('The build stopped');
    expect(r.stderr).toContain('please log in');
    expect(onFile().page?.lines).toEqual(TWO);
    // The finished part stays.
    expect(onFile().notes).toHaveLength(2);
  });

  it('names the path when the file cannot be written, and leaves it whole', async () => {
    seed();
    const before = bytes();
    fs.chmodSync(rulePagePath(global), 0o444);
    const r = await rules('drop', '1');
    fs.chmodSync(rulePagePath(global), 0o600);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(rulePagePath(global));
    expect(bytes()).toBe(before);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'names a session file that it cannot read, and goes on',
    async () => {
      typed();
      session('locked', ['never read'], '2026-12-02');
      const file = path.join(home, '.claude', 'projects', 'p', 'locked.jsonl');
      fs.chmodSync(file, 0o000);
      expect(await ok('build')).toContain(`Cannot read a session file, so it is left out: ${file}`);
    },
  );

  it('prints one line for each reason that left a folder out', async () => {
    const off = path.join(dir, 'off');
    config(path.join(off, '.hippo'), { capture: { userMessages: false } });
    session('off', ['private words'], '2026-12-01', off);
    session('gone', ['more words'], '2026-12-01', path.join(dir, 'gone'));
    const out = await ok('build', '--dry-run');
    expect(out).toContain('1 folder is left out: its settings say so.');
    const hint = 'it is gone.\nTo read them: hippo rules build --deleted-folders\n';
    expect(out).toContain(`1 folder is left out: ${hint}`);
    expect(out.match(/To read them/g)).toHaveLength(1);
    expect(out).toContain('No new messages.');
  });

  const gone = (name: string): string => path.join(dir, name);

  it('keeps the date of the page when a build reads deleted folders', async () => {
    const key = `${path.basename(dir)}/one (deleted folder)`;
    writeRuleBook(global, bookWith(pageOf(), key));
    session('old', ['answer first please', 'short words please'], '2026-12-01', gone('one'));
    await ok('build', '--deleted-folders');
    expect(onFile(key).page?.builtAt).toBe(BUILT);
  });

  it('reads a folder that was deleted after the last build of deleted folders from its start', async () => {
    const first = gone(path.join('old', 'work', 'api'));
    const later = gone(path.join('new', 'work', 'api'));
    fs.mkdirSync(path.join(later, '.git'), { recursive: true });
    session('first', ['answer first please', 'short words please'], '2026-12-03', first);
    session('second', ['use a table'], '2026-12-01', later);
    await ok('build', '--deleted-folders');
    const mark = onFile('work/api (deleted folder)').deletedReadTo;
    expect(onFile('work/api (deleted folder)').deletedRead).toEqual({ [first]: mark });
    fs.rmSync(later, { recursive: true, force: true });
    const before = starts();
    const out = await ok('build', '--deleted-folders');
    expect(out).toContain('1 message from 1 project since 1 Dec.');
    // The build read only old messages, and still joined them.
    expect(starts()).toBeGreaterThan(before + 1);
    expect(onFile('work/api (deleted folder)').deletedReadTo).toBe(mark);
    expect(onFile('work/api (deleted folder)').deletedRead).toEqual({
      [first]: mark,
      [later]: '2026-12-01T10:00:00.000Z',
    });
    expect(await ok('build', '--deleted-folders')).toContain('No new messages.');
  });

  it('marks the folders of an old page at a build with nothing new, so a later deleted folder is read', async () => {
    const first = gone(path.join('old', 'work', 'api'));
    const later = gone(path.join('new', 'work', 'api'));
    fs.mkdirSync(path.join(later, '.git'), { recursive: true });
    session('first', ['answer first please', 'short words please'], '2026-12-03', first);
    session('second', ['use a table'], '2026-12-01', later);
    await ok('build', '--deleted-folders');
    // The file as an older release wrote it: one page, and one mark for all deleted folders.
    const { deletedRead: _marks, ...old } = onFile('work/api (deleted folder)');
    const onePage = { ...old, page: { ...old.page!, joinedTo: joinMark(old) } };
    fs.writeFileSync(rulePagePath(global), JSON.stringify(onePage));
    expect(await ok('build', '--deleted-folders')).toContain('Nothing new to read.');
    expect(onFile('work/api (deleted folder)').deletedRead).toEqual({
      [first]: old.deletedReadTo,
    });
    const before = starts();
    expect(await ok('build', '--deleted-folders')).toContain('Nothing new to read.');
    expect(starts()).toBe(before);
    fs.rmSync(later, { recursive: true, force: true });
    expect(await ok('build', '--deleted-folders')).toContain('1 message from 1 project since 1 Dec.');
  });

  const hook = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'hippo session-rules' }] }] } };
  it.each([
    ['only the plugin', { enabledPlugins: { 'hippo-memory@hippo': true } }, false],
    ['the installed hook', hook, false],
    ['neither', { enabledPlugins: { 'hippo-memory@hippo': false } }, true],
  ])('knows the session hook from %s', async (_name, settings, warns) => {
    config(path.join(home, '.claude'), {});
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify(settings));
    const out = await ok('build', '--dry-run');
    expect(out.includes('hippo hook install claude-code')).toBe(warns);
  });

  it('refuses a second build and a drop while a build runs', async () => {
    typed();
    seed(TWO, { readTo: '2026-11-01T00:00:00.000Z' });
    const release = path.join(dir, 'release');
    answerWith({ waitFile: release });
    const first = hippoRunAsync(['rules', 'build'], { cwd: bare, env: process.env });
    await waitFor(() => starts() > 0, { timeoutMs: 15_000, what: 'the first build to call claude' });
    const before = bytes();
    for (const words of [['build'], ['drop', '1'], ['forget']]) {
      const r = await rules(...words);
      expect([words, r.status]).toEqual([words, 1]);
      expect(r.stderr).toContain('A build runs now, try again when it ends.');
    }
    expect(bytes()).toBe(before);
    fs.writeFileSync(release, '');
    expect((await first).status).toBe(0);
    // The new lines share no note with the seeded ones, so they have numbers of their own.
    const [kept] = onFile().page?.lines ?? [];
    expect(await ok('drop', String(kept?.n))).toContain('Removed');
  });

  // The signal is raised in this process: Windows has none to send to a child.
  it('keeps the finished parts and frees the lock on Ctrl-C', async () => {
    const long = Array.from({ length: 60 }, (_, i) => `answer first please ${i} ${'x'.repeat(3000)}`);
    session('long', long);
    answerWith({ hangAfter: 3 });
    const running = rules('build');
    await waitFor(() => starts() > 3, { timeoutMs: 15_000, what: 'the second batch' });
    process.emit('SIGINT');
    const heardAgain = process.emit('SIGINT');
    const r = await running;
    // A second Ctrl-C with no listener would end hippo.
    expect(heardAgain).toBe(true);
    expect([r.status, r.stderr.includes('you stopped the build')]).toEqual([1, true]);
    expect(onFile().notes.length).toBeGreaterThan(0);
    expect(await ok('forget')).toContain('Deleted');
  });
});

const hookRun = (cwd = bare) =>
  runCliAs(['session-rules'], { cwd, input: JSON.stringify({ session_id: 's1', hook_event_name: 'SessionStart' }) });

interface HookOutput {
  readonly systemMessage?: string;
  readonly hookSpecificOutput?: { readonly additionalContext: string };
}

const parsed = (stdout: string): HookOutput => JSON.parse(stdout);
const context = async (cwd?: string): Promise<string> => {
  const { stdout } = await hookRun(cwd);
  return stdout === '' ? '' : (parsed(stdout).hookSpecificOutput?.additionalContext ?? '');
};

const TYPED_HEADING = '## Rules from the user';
const RULE = 'start every answer with the result';
/** A row as capture writes it for a rule the person typed in the project `bare`; `n` sets its age. */
function taught(text = RULE, n = 0): void {
  const row = createMemory(text, {
    source: 'capture',
    confidence: 'observed',
    pinned: true,
    tags: ['rule', 'captured', USER_RULE_TAG],
  });
  const created = new Date(Date.parse(READ_TO) + n * 60_000).toISOString();
  writeEntry(global, { ...row, originProject: 'bare', created });
}

const at = (days: number, from = BUILT): void =>
  void vi.stubEnv('HIPPO_FAKE_NOW', new Date(Date.parse(from) + days * DAY_MS).toISOString());

function ledger(): { items: number; tokens: number }[] {
  const db = openHippoDb(global);
  try {
    const rows = db.prepare("SELECT items, tokens FROM token_ledger WHERE surface = 'session_start'").all() as Array<{
      items: number;
      tokens: number;
    }>;
    return rows.map((row) => ({ items: Number(row.items), tokens: Number(row.tokens) }));
  } finally {
    closeHippoDb(db);
  }
}

function project(name: string): string {
  const root = path.join(dir, name);
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.writeFileSync(path.join(root, '.hippo-project.json'), JSON.stringify({ id: name }));
  return root;
}

describe('the page at session start', () => {
  it('prints the typed rules as before when there is no page file', async () => {
    taught();
    const additionalContext = `${TYPED_HEADING}\n- ${RULE} (2Dec26)`;
    expect((await hookRun()).stdout).toBe(
      JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }),
    );
  });

  it('prints the page first, then the typed rules, and books both', async () => {
    taught();
    seed();
    at(1);
    const out = parsed((await hookRun()).stdout);
    const text = out.hookSpecificOutput?.additionalContext ?? '';
    expect(text.startsWith("## The user's rule page\n")).toBe(true);
    expect(text).toContain(`- ${FIRST}\n- ${SECOND}\n\n${TYPED_HEADING}\n- ${RULE}`);
    expect(out.systemMessage).toBeUndefined();
    expect(ledger()).toEqual([{ items: 3, tokens: estimateTokens(text) }]);
    expect(starts()).toBe(0);
  });

  it('stays under 10,000 characters and counts the rules it left out', async () => {
    for (let i = 0; i < 16; i++) taught(`typed rule ${i}: ${`word${i} `.repeat(80)}`, i);
    seed(Array.from({ length: 40 }, (_, i) => line(i + 1, `page rule ${i} ${'y'.repeat(250)}`)));
    const text = await context();
    const shown = text.match(/typed rule \d+:/g)?.length ?? 0;
    expect(text.length).toBeLessThanOrEqual(10_000);
    expect(text).toMatch(/\(\d+ more lines: hippo rules\)/);
    expect(shown).toBeGreaterThan(0);
    expect(text).toContain(`(${16 - shown} more rules are not shown.`);
    // The newest stay.
    expect(text).toContain('typed rule 15:');
  });

  it('says in hippo rules how many lines at the end a session start leaves out', async () => {
    seed(Array.from({ length: 40 }, (_, i) => line(i + 1, `page rule ${i} ${'y'.repeat(250)}`)));
    const cut = (await context()).match(/\((\d+) more lines: hippo rules\)/)?.[1];
    expect(cut).toBeDefined();
    expect(await ok()).toContain(`it leaves out up to ${cut} lines at the end.`);
    seed();
    expect(await ok()).not.toContain('leaves out');
  });

  it('shows a project its own page, and home the page of home', async () => {
    const theirs = pageOf([line(2, 'alphanova: check the day.', 'alphanova')]);
    const pages = { '': pageOf([line(1, FIRST)]), alphanova: theirs };
    writeRuleBook(global, { ...bookWith(theirs), pages });
    const own = await context(project('alphanova'));
    expect(own).toContain('check the day');
    expect(own).not.toContain(FIRST);
    expect(await context(project('other'))).toBe('');
    const atHome = await context(home);
    expect(atHome).toContain(FIRST);
    expect(atHome).not.toContain('check the day');
    // Under a plain folder name stand the lines of every folder that has it.
    const namesake = path.join(dir, 'copy', 'alphanova');
    fs.mkdirSync(path.join(namesake, '.git'), { recursive: true });
    expect(await context(namesake)).not.toContain('check the day');
  });

  const storeOff = (): void => config(path.join(bare, '.hippo'), { pinnedInject: { enabled: false } });
  // `rules build` makes the global folder without a store, so no store there carries the switch.
  const noStore = (): void => {
    global = makeRoot('rules-no-store', { init: false });
    vi.stubEnv('HIPPO_HOME', global);
    seed();
  };
  const offWithNoStore = (): void => (noStore(), config(global, { pinnedInject: { enabled: false } }));
  it('prints the page on a machine with no store, and makes none', async () => {
    noStore();
    expect(await context()).toContain(`- ${FIRST}\n- ${SECOND}`);
    expect(fs.readdirSync(global)).toEqual(['rule-page.json']);
  });

  it('keeps the page out of git when the folder has no database', async () => {
    noStore();
    typed();
    await ok('build');
    expect(fs.existsSync(path.join(global, 'hippo.db'))).toBe(false);
    expect(fs.readFileSync(path.join(global, '.gitignore'), 'utf8')).toContain('rule-page.json*\n');
  });

  it.each([
    ['rules off, with no store anywhere', offWithNoStore],
    ['rules off in a folder that has settings and no database', storeOff],
    ['another tenant', (): void => void vi.stubEnv('HIPPO_TENANT', 'other')],
    ['rules off, in a folder with no store', (): void => config(global, { pinnedInject: { enabled: false } })],
    ['rules off in the store of the folder', (): void => (initTestStore(path.join(bare, '.hippo')), storeOff())],
    ['a shared global store', (): void => config(global, { sharedStore: true })],
    ['a build with no join yet', (): void => seed([], { page: null })],
  ])('prints what it prints with no page, and no reminder, with %s', async (_name, arrange) => {
    taught();
    at(40);
    seed();
    arrange();
    const before = (await hookRun()).stdout;
    fs.rmSync(rulePagePath(global));
    expect(before).toBe((await hookRun()).stdout);
    expect(before).not.toContain('rule page');
  });

  it('logs one line with the path for an unreadable file, and prints the typed rules', async () => {
    taught();
    const without = (await hookRun()).stdout;
    fs.writeFileSync(rulePagePath(global), '{"secretword": ');
    const r = await hookRun();
    expect([r.status, r.stdout]).toEqual([0, without]);
    const logged = r.stderr.trim().split('\n');
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('SyntaxError');
    expect(logged[0]).toContain('rule-page.json');
    expect(logged[0]).not.toContain('secretword');
  });

  it('prints nothing to a session in the holdout', async () => {
    taught();
    seed();
    at(40);
    config(global, { pilot: { holdoutRateBp: 10_000 } });
    expect((await hookRun()).stdout).toBe('');
  });

  it.each([
    ['a folder with a store', true],
    ['a folder with none', false],
  ])('fails as before on broken global settings, from %s', (_name, withStore) => {
    if (withStore) initTestStore(path.join(bare, '.hippo'));
    seed();
    configText(global, '{ broken');
    const r = hippoRun(['session-rules'], { cwd: bare, env: process.env, input: '{"session_id":"s1"}' });
    expect([r.status, r.stdout]).toEqual([1, '']);
    expect(r.stderr).toContain('config.json could not be loaded');
  });

  const remind = (days: number): string => `hippo: your rule page is ${days} days old. Refresh it: hippo rules build`;
  it.each([
    ['13.9 days', 13.9, undefined],
    ['14 days', 14, remind(14)],
    ['40.5 days', 40.5, remind(40)],
    // Built on a Saturday, read on the Monday after day 14.
    ['16 days', 16, remind(16)],
  ])('reminds by age: %s', async (_name, days, want) => {
    seed();
    at(days);
    expect(parsed((await hookRun()).stdout).systemMessage).toBe(want);
  });

  it.each([
    ['saving', { capture: { userMessages: false } }],
    ['rules', { pinnedInject: { enabled: false } }],
  ])('shows an old page with no reminder with %s off in the global store', async (_name, off) => {
    initTestStore(path.join(bare, '.hippo'));
    seed();
    config(global, off);
    at(20);
    const out = parsed((await hookRun()).stdout);
    expect(out.systemMessage).toBeUndefined();
    expect(out.hookSpecificOutput?.additionalContext).toContain(FIRST);
  });

  it('reminds with no line to show: only the message, and no ledger row', async () => {
    seed([]);
    at(14);
    expect((await hookRun()).stdout).toBe(JSON.stringify({ systemMessage: remind(14) }));
    expect(ledger()).toEqual([]);
  });

  it('ends the reminder after a build that found nothing new', async () => {
    seed();
    at(20);
    expect(await ok('build')).toContain('Nothing new to read.');
    expect(parsed((await hookRun()).stdout).systemMessage).toBeUndefined();
    expect(starts()).toBe(0);
  });
});

describe('hippo rules build --deleted-folders', () => {
  const NORTHWIND = 'Northwind: ship on Friday.';
  const CONTOSO = 'Contoso: bill in euros.';
  const COMMAND = 'hippo rules build --deleted-folders';
  const old = (name: string): string => path.join(dir, 'old', name);

  function twoDeleted(): void {
    session('n', [NORTHWIND], '2026-12-01', old('Northwind'));
    session('c', [CONTOSO], '2026-12-02', old('Contoso'));
    // Each folder is its own build, so the lines come from the messages that the call holds.
    answerWith({ echo: true });
  }

  it('reads them after the normal build passed them by, and shows their rules in no session', async () => {
    twoDeleted();
    session('live', ['use the live folder'], '2026-12-03');
    expect(await ok('build')).toContain(`2 folders are left out: they are gone.\nTo read them: ${COMMAND}\n`);
    const { readTo } = onDisk();
    const before = [starts(), bytes()];
    const dry = await ok('build', '--deleted-folders', '--dry-run');
    expect(dry).toContain('2 messages from 2 projects since 1 Dec.');
    expect(dry).toContain(`${COMMAND} --dry-run stops before any call.`);
    expect(dry).not.toContain('To read them');
    expect([starts(), bytes()]).toEqual(before);

    await ok('build', '--deleted-folders');
    const contosoPage = onFile('old/Contoso (deleted folder)');
    expect([onDisk().readTo, contosoPage.deletedReadTo]).toEqual([readTo, '2026-12-02T10:00:00.000Z']);
    const contoso = await context(project('contoso'));
    expect(contoso).not.toContain(NORTHWIND);
    expect(contoso).not.toContain(CONTOSO);
    const atHome = await context(home);
    expect(atHome).not.toContain(NORTHWIND);
    expect(atHome).not.toContain(CONTOSO);
    const all = await ok('--all');
    expect(all).toMatch(/Northwind \(deleted folder\)\nYour rules.+\n +\d+ {2}Northwind: ship/);
    expect(all).toMatch(/Contoso \(deleted folder\)\nYour rules.+\n +\d+ {2}Contoso: bill/);
    expect(all).not.toContain('did not finish');

    const calls = starts();
    expect(await ok('build', '--deleted-folders')).toContain('Nothing new to read.');
    expect(starts()).toBe(calls);
  });

  it('names its own command when it stops', async () => {
    twoDeleted();
    answerWith({ stdout: '', stderr: 'not signed in', exit: 1 });
    const r = await rules('build', '--deleted-folders');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`Finished parts are saved; ${COMMAND} goes on from there.`);
  });
});
