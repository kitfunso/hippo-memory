// A rule that a person typed shows in the project where they typed it, and no model call holds the words
// of two projects: real commands, a real database and a fake `claude` that answers from its own prompt.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedId } from '../../src/base/scope/project-identity.js';
import type { RulePage } from '../../src/domain/rule-page/page.js';
import { resolveProjectIdentity } from '../../src/host/project-identity.js';
import { cleanPersonFiles } from '../../src/infra/files/person-files.js';
import { personFileStore } from '../../src/surface/open-store.js';
import { fakeClaudeAnswers, fakeClaudeOnPath, type FakeAnswer } from '../_helpers/fake-claude.js';
import { makeRoot } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';

const WALRUS = 'From now on always run the walrus sandbox before a release';
const HERON = 'From now on always run the heron linter before a commit';
const OTTER = 'From now on always write the otter dates in full';
const BADGER = 'From now on always sort the badger list by name';
const NOTICE =
  'each project now has a rule page of its own, and your old page is not used any more. ' +
  'Make the new pages once: hippo rules build';

let dir: string;
let home: string;
let global: string;
let record: string;
let inA: string;
let treeOfA: string;
let inB: string;
let nowhere: string;
let sessions = 0;
let minute = 0;

function git(cwd: string, ...args: string[]): void {
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
  execFileSync('git', [...identity, ...args], { cwd, stdio: 'pipe' });
}

function folder(name: string): string {
  const at = path.join(dir, name);
  fs.mkdirSync(at, { recursive: true });
  return at;
}

const named = (at: string, id: string): void =>
  fs.writeFileSync(path.join(at, '.hippo-project.json'), JSON.stringify({ id }));

beforeEach(() => {
  minute = 0;
  dir = fs.realpathSync.native(makeRoot('pages', { init: false }));
  home = folder('home');
  global = fs.realpathSync.native(makeRoot('pages-global'));
  nowhere = folder('nowhere');
  inA = folder('a');
  git(inA, 'init', '-q');
  named(inA, 'walrus-works');
  git(inA, 'add', '.');
  git(inA, 'commit', '-q', '-m', 'seed');
  treeOfA = path.join(dir, 'a-tree');
  git(inA, 'worktree', 'add', '-q', '--detach', treeOfA);
  inB = folder('b');
  folder('b/.git');
  named(inB, 'heron-house');
  record = fakeClaudeOnPath(dir);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(home, '.claude'));
  vi.stubEnv('HIPPO_HOME', global);
  vi.stubEnv('HIPPO_TENANT', '');
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  answerWith();
});

const answerWith = (extra: FakeAnswer = {}): void => fakeClaudeAnswers(dir, { echo: true, ...extra });

/** One chat of Claude Code in `cwd`, each message a minute after the last one of the test. */
function chat(cwd: string, ...texts: string[]) {
  const id = `chat-${++sessions}`;
  const projects = path.join(home, '.claude', 'projects', 'p');
  fs.mkdirSync(projects, { recursive: true });
  const lines = texts.map((content) =>
    JSON.stringify({
      type: 'user',
      timestamp: new Date(Date.UTC(2026, 11, 1, 10, ++minute)).toISOString(),
      sessionId: id,
      cwd,
      message: { role: 'user', content },
    }),
  );
  const file = path.join(projects, `${id}.jsonl`);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return { id, file };
}

async function hippo(cwd: string, args: string[], input?: string): Promise<string> {
  const r = await runCliAs(args, input === undefined ? { cwd } : { cwd, input });
  expect([args, r.status, r.status === 0 ? '' : r.stderr]).toEqual([args, 0, '']);
  return r.stdout;
}

/** A chat whose end saved its rules word for word, as the session-end hook does. */
async function taught(cwd: string, text: string): Promise<void> {
  const { id, file } = chat(cwd, `${text}.`);
  await hippo(cwd, ['__session-end-worker', '--transcript', file, '--session-id', id]);
}

async function hookJson(cwd: string, args: string[]) {
  const input = JSON.stringify({
    session_id: `reader-${++sessions}`,
    prompt: 'walrus sandbox, heron linter, otter dates, badger list',
  });
  const out = await hippo(cwd, args, input);
  return out === '' ? {} : JSON.parse(out);
}

// A call with only a reminder to say carries no context.
const hook = async (cwd: string, args: string[]): Promise<string> =>
  (await hookJson(cwd, args)).hookSpecificOutput?.additionalContext ?? '';

const atStart = (cwd: string): Promise<string> => hook(cwd, ['session-rules']);
const atPrompt = (cwd: string): Promise<string> =>
  hook(cwd, ['context', '--pinned-only', '--include-recent', '5', '--format', 'additional-context']);

const prompts = (): string[] =>
  fs.existsSync(record)
    ? fs
        .readFileSync(record, 'utf8')
        .trim()
        .split('\n')
        .map((line) => String(JSON.parse(line).stdin))
    : [];

/** The file as an older hippo wrote it: one page for all projects. */
const oldPage = (page: Omit<RulePage, 'version'>): void =>
  fs.writeFileSync(path.join(global, 'rule-page.json'), JSON.stringify({ version: 1, ...page }));

/** Makes the fake answer each join with these rows. */
function joinSays(rows: object[]): void {
  const stdout = JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(rows) });
  answerWith({ join: { echo: false, stdout } });
}

/** The numbered lines that `hippo rules` prints. */
const numbered = (out: string): [number, string][] =>
  [...out.matchAll(/^ *(\d+) {2}(.+)$/gm)].map((m) => [Number(m[1]), m[2]]);

/** A repo with no remote yet. This process knows `at` by its first name for good, so a test works in
 * `below` once the remote is there. */
function localRepo(name: string) {
  const config = path.join(folder(`${name}/.git`), 'config');
  fs.writeFileSync(config, '');
  const url = 'https://example.invalid/walrus/works.git';
  const getsRemote = (): void => fs.writeFileSync(config, `[remote "origin"]\n\turl = ${url}\n`);
  return { at: path.join(dir, name), below: folder(`${name}/src`), getsRemote };
}

describe('the rule page of one project', () => {
  it('shows a rule typed in A at both hooks in A and its worktree, and in no other place', async () => {
    const places = [
      [inA, WALRUS],
      [inB, HERON],
      [home, OTTER],
      [nowhere, BADGER],
    ] as const;
    for (const [cwd, rule] of places) await taught(cwd, rule);
    await hippo(inA, ['rules', 'build']);
    // Soft, so one run names each hook and each place that is wrong.
    for (const [hookName, read] of [
      ['start', atStart],
      ['prompt', atPrompt],
    ] as const) {
      for (const cwd of [inA, treeOfA]) expect.soft(await read(cwd), `${hookName} ${cwd}`).toContain('walrus');
      for (const [cwd, own] of places.slice(1)) {
        const text = await read(cwd);
        expect.soft(text, `${hookName} ${cwd}`).toContain(own);
        expect.soft(text, `${hookName} ${cwd}`).not.toContain('walrus');
      }
    }
  });

  it('sends no model call the words of two projects', async () => {
    chat(inA, `${WALRUS}.`);
    chat(inB, `${HERON}.`);
    chat(home, `${OTTER}.`);
    await hippo(inA, ['rules', 'build']);
    const words = ['walrus', 'heron', 'otter'];
    const held = prompts().map((prompt) => words.filter((word) => prompt.includes(word)));
    expect(held.filter((found) => found.length !== 1)).toEqual([]);
    expect(new Set(held.flat())).toEqual(new Set(words));
  });

  it('with automatic on, a typed build marks what it read as read, also when it stops', async () => {
    const auto = { since: '2026-12-01T10:01:30.000Z', calls: { day: '2026-12-01', n: 2 } };
    const book = { version: 2, pages: {}, nextLine: 1, readTo: null, builtAt: null, auto };
    const pages = path.join(global, 'rule-pages.json');
    fs.writeFileSync(pages, JSON.stringify(book));
    // Messages at minutes 1, 2 and 3; automatic is on from between the first two.
    chat(inA, 'Walrus one rule.', 'Walrus two rule.');
    chat(inB, `${HERON}.`);
    answerWith({ failOn: 'heron' });
    expect((await runCliAs(['rules', 'build'], { cwd: inA })).status).toBe(1);

    const saved = JSON.parse(fs.readFileSync(pages, 'utf8')).auto;
    expect(saved).toEqual({ ...auto, read: ['2026-12-01T10:02:00.000Z'] });
  });

  it('keeps the first project when a build stops in the second, and reads only the second again', async () => {
    chat(inA, `${WALRUS}.`);
    chat(inB, `${HERON}.`);
    answerWith({ failOn: 'heron' });
    const stopped = await runCliAs(['rules', 'build'], { cwd: inA });
    expect([stopped.status, stopped.stderr]).toEqual([1, expect.stringContaining('The build stopped')]);
    expect(await atStart(inA)).toContain(WALRUS);
    expect(await atStart(inB)).not.toContain(HERON);

    const before = prompts().length;
    answerWith();
    await hippo(inA, ['rules', 'build']);
    expect(prompts().slice(before).join('\n')).not.toContain('walrus');
    expect(await atStart(inB)).toContain(HERON);
  });

  it('still counts the 14 days from the last build that ended, and lists a page with no line yet', async () => {
    chat(inA, `${WALRUS}.`);
    vi.stubEnv('HIPPO_FAKE_NOW', '2026-12-01T12:00:00.000Z');
    await hippo(inA, ['rules', 'build']);
    chat(inA, `${BADGER}.`);
    chat(inB, `${HERON}.`);
    // The notes of B are read, and its first join stops.
    answerWith({ join: { failOn: 'heron' } });
    vi.stubEnv('HIPPO_FAKE_NOW', '2026-12-16T12:00:00.000Z');
    const stopped = await runCliAs(['rules', 'build'], { cwd: inA });
    expect([stopped.status, stopped.stderr]).toEqual([1, expect.stringContaining('The build stopped')]);

    expect(await hippo(inA, ['rules'])).toContain('1 other page: hippo rules --all');
    const all = await hippo(inA, ['rules', '--all']);
    expect(all).toContain('heron-house\nThe build did not finish: run hippo rules build again');
    vi.stubEnv('HIPPO_FAKE_NOW', '2026-12-17T12:00:00.000Z');
    // A chat start asks for the typed command only with automatic off.
    await hippo(inA, ['rules', 'off']);
    for (const cwd of [inA, inB]) {
      const { systemMessage } = await hookJson(cwd, ['session-rules']);
      expect.soft(systemMessage, cwd).toContain('your rule page is 16 days old');
    }

    answerWith();
    await hippo(inA, ['rules', 'build']);
    expect((await hookJson(inB, ['session-rules'])).systemMessage).toBeUndefined();
  });

  it('drops a line of one project, moves no number of another and uses no number twice', async () => {
    chat(inA, 'Walrus one rule.', 'Walrus two rule.');
    chat(inB, 'Heron one rule.', 'Heron two rule.');
    await hippo(inA, ['rules', 'build']);
    const first = numbered(await hippo(inA, ['rules']));
    const others = numbered(await hippo(inB, ['rules']));
    expect([first.map(([, text]) => text), others.map(([, text]) => text)]).toEqual([
      ['Walrus one rule.', 'Walrus two rule.'],
      ['Heron one rule.', 'Heron two rule.'],
    ]);
    const all = await hippo(inA, ['rules', '--all']);
    expect(numbered(all)).toEqual([...first, ...others]);
    expect(all).toContain('heron-house');

    // From B: the number alone names the line.
    await hippo(inB, ['rules', 'drop', String(first[0][0])]);
    chat(inA, 'Walrus new rule.');
    await hippo(inA, ['rules', 'build']);
    const after = numbered(await hippo(inA, ['rules']));
    expect(numbered(await hippo(inB, ['rules']))).toEqual(others);
    expect(after).toEqual([first[1], [expect.any(Number), 'Walrus new rule.']]);
    expect([...first, ...others].map(([n]) => n)).not.toContain(after[1][0]);
  });

  it('goes on from the page that a folder had before it got its remote', async () => {
    const { at: early, below, getsRemote } = localRepo('early');
    chat(early, 'Walrus one rule.', 'Walrus two rule.', 'Walrus three rule.');
    await hippo(early, ['rules', 'build']);
    const [, [two], [three]] = numbered(await hippo(early, ['rules']));
    await hippo(early, ['rules', 'drop', String(three)]);
    expect(await atStart(early)).toContain('Walrus one rule.');
    getsRemote();
    expect(await atStart(below)).toContain('Walrus one rule.');

    const before = prompts().length;
    chat(below, 'Stop the walrus one rule.');
    // The join gives the dropped line again, and leaves out the one that the person took back.
    joinSays(['Walrus two rule.', 'Walrus three rule.'].map((rule) => ({ rule, from: [1] })));
    await hippo(below, ['rules', 'build']);
    expect(prompts().slice(before).join('\n')).toContain('Walrus one rule.');
    expect((await atStart(below)).match(/^- .+$/gm)).toEqual(['- Walrus two rule.']);
    expect(numbered(await hippo(below, ['rules']))).toEqual([[two, 'Walrus two rule.']]);
  });

  it('shows the rules of a folder beside those of a second checkout, and joins them with no loss', async () => {
    const [first, second] = [localRepo('first'), localRepo('second')];
    chat(first.at, 'Walrus one rule.');
    chat(second.at, 'Heron one rule.');
    await hippo(first.at, ['rules', 'build']);
    for (const { at } of [first, second]) await atStart(at);
    const [[walrus]] = numbered(await hippo(first.at, ['rules']));
    for (const { getsRemote } of [first, second]) getsRemote();
    chat(second.below, 'Otter one rule.');
    // Only the second checkout has a new message, so the page of the first folder waits.
    await hippo(second.below, ['rules', 'build']);
    const lines = async (cwd: string) => ((await atStart(cwd)).match(/^- .+$/gm) ?? []).sort();
    const both = ['- Heron one rule.', '- Otter one rule.'];
    expect(await lines(second.below)).toEqual(both);
    expect(await lines(first.below)).toEqual([...both, '- Walrus one rule.']);
    expect(await hippo(first.below, ['rules'])).toContain('These lines are from 2 pages');

    chat(first.below, 'Stoat one rule.');
    await hippo(first.below, ['rules', 'build']);
    const all = [...both, '- Stoat one rule.', '- Walrus one rule.'];
    for (const { below } of [first, second]) expect(await lines(below)).toEqual(all);
    await hippo(first.below, ['rules', 'drop', String(walrus)]);
    expect(await lines(first.below)).toEqual(all.slice(0, 3));
  });

  it('shows the page of a shared remote to a checkout with its own project file, and joins none of it', async () => {
    const [main, own] = [localRepo('main'), localRepo('own')];
    for (const { getsRemote } of [main, own]) getsRemote();
    named(own.at, 'otter-office');
    chat(main.below, 'Walrus one rule.');
    await hippo(main.below, ['rules', 'build']);
    const before = prompts().length;
    chat(own.below, 'Otter one rule.');
    await hippo(own.below, ['rules', 'build']);
    expect(prompts().slice(before).join('\n')).not.toMatch(/walrus/i);
    expect(await atStart(own.below)).toContain('Otter one rule.');
    expect(await atStart(own.below)).toContain('Walrus one rule.');
    expect(await atStart(main.below)).not.toContain('Otter one rule.');
    const shown = await hippo(own.below, ['rules']);
    expect(shown).toContain('These lines are from 2 pages');
    const [walrus] = numbered(shown).find(([, text]) => text === 'Walrus one rule.') ?? [];
    await hippo(own.below, ['rules', 'drop', String(walrus)]);
    // A page with no line left is not counted.
    expect(await hippo(own.below, ['rules'])).not.toContain('pages');
  });

  it('keeps the number of a line only while its words stay', async () => {
    const rows = (...rules: string[]) => rules.map((rule) => ({ rule, from: [1] }));
    chat(inA, `${WALRUS}.`);
    joinSays(rows('Walrus one.', 'Walrus two.'));
    await hippo(inA, ['rules', 'build']);
    chat(inA, `${BADGER}.`);
    joinSays(rows('Walrus two.', 'Walrus three.'));
    await hippo(inA, ['rules', 'build']);
    expect(numbered(await hippo(inA, ['rules']))).toEqual([
      [2, 'Walrus two.'],
      [3, 'Walrus three.'],
    ]);
  });
});

describe('after the page of an older hippo', () => {
  const file = (): string => path.join(global, 'rule-page.json');

  /** A git folder with no remote and no project file, as `name`. */
  function repo(name: string): string {
    folder(`${name}/.git`);
    return folder(name);
  }

  /** The one page of an older hippo: a note and a line for each rule, under its label. */
  function pageWith(rows: ReadonlyArray<readonly [rule: string, project: string | null]>): void {
    const at = '2026-12-02T10:00:00.000Z';
    const notes = rows.map(([rule, project], i) => ({ id: i + 1, rule, applies: 'always', at, project, quote: rule }));
    const lines = rows.map(([text, project], i) => ({ n: i + 1, text, project, from: [i + 1] }));
    const page = { builtAt: at, joinedTo: at, lines };
    oldPage({ readTo: at, nextId: rows.length + 1, notes, page, dropped: [] });
  }

  const told = async (cwd: string): Promise<string> => (await hookJson(cwd, ['session-rules'])).systemMessage ?? '';

  it.each([
    ['a plain folder name', false],
    ['a plain folder name, beside a note of the newer name~hash', true],
  ])('a rule of an older page under %s shows in its folder after one build', async (_name, both) => {
    const api = repo('api');
    const newer = sharedId(resolveProjectIdentity(api));
    expect(newer).toMatch(/^api~/);
    const rows = [[WALRUS, 'api'] as const, ...(both ? [[BADGER, newer] as const] : [])];
    chat(api, ...rows.map(([rule]) => `${rule}.`));
    pageWith(rows);
    await hippo(api, ['rules', 'off']);
    expect(await told(api)).toContain('hippo rules build');

    await hippo(api, ['rules', 'build']);

    const shown = await atStart(api);
    for (const [rule] of rows) expect.soft(shown).toContain(rule);
    expect.soft(await told(api)).toBe('');
  });

  it('starts empty, shows each rule only where it was typed, and leaves the old file as it was', async () => {
    const api = repo('api');
    const places = [
      [api, WALRUS],
      [repo('web'), HERON],
      [home, OTTER],
    ] as const;
    for (const [cwd, rule] of places) chat(cwd, `${rule}.`);
    pageWith([
      [WALRUS, 'api'],
      [HERON, 'web'],
      [OTTER, null],
    ]);
    const was = fs.readFileSync(file());
    for (const [cwd] of places) expect.soft(await atStart(cwd), cwd).toBe('');

    await hippo(api, ['rules', 'build']);

    for (const [cwd, own] of places) {
      const shown = (await atStart(cwd)).match(/^- .+$/gm) ?? [];
      expect.soft(shown, cwd).toEqual([`- ${own}.`]);
    }
    const [[n]] = numbered(await hippo(api, ['rules']));
    await hippo(api, ['rules', 'drop', String(n)]);
    await hippo(api, ['rules']);
    expect(fs.readFileSync(file())).toEqual(was);
  });

  const pagesFile = (): string => path.join(global, 'rule-pages.json');
  const stays = (): string => `Your old page stays in ${file()}. hippo rules forget deletes it.`;

  it('asks in one sentence until a build ends, at a chat start and in hippo rules, and then says once where the old page stays', async () => {
    const api = repo('api');
    chat(api, `${WALRUS}.`);
    // A person who never had a page is asked for nothing.
    expect([await told(api), await hippo(api, ['rules'])]).toEqual(['', 'No page yet: hippo rules build\n']);

    pageWith([[WALRUS, 'api']]);
    await hippo(api, ['rules', 'off']);
    const off = 'Automatic: off. Start it: hippo rules on';
    expect([await told(api), await hippo(api, ['rules'])]).toEqual([`hippo: ${NOTICE}`, `${NOTICE}\n${off}\n`]);
    const config = path.join(global, 'config.json');
    const quiet = [{ capture: { userMessages: false } }, { pinnedInject: { enabled: false } }, { sharedStore: true }];
    for (const off of quiet) {
      fs.writeFileSync(config, JSON.stringify(off));
      expect.soft(await told(api), JSON.stringify(off)).toBe('');
    }
    fs.rmSync(config);
    vi.stubEnv('HIPPO_TENANT', 'other');
    expect.soft(await told(api)).toBe('');
    vi.stubEnv('HIPPO_TENANT', '');

    expect(await hippo(api, ['rules', 'build'])).toContain(stays());
    expect.soft(await told(api)).toBe('');
    expect.soft(await hippo(api, ['rules'])).not.toContain(NOTICE);
    chat(api, `${BADGER}.`);
    expect.soft(await hippo(api, ['rules', 'build'])).not.toContain('Your old page stays');
  });

  it.each([
    ['both files', true, true],
    ['the old page alone', true, false],
    ['the new pages alone', false, true],
  ])('rules forget deletes and names %s', async (_name, old, built) => {
    chat(inA, `${WALRUS}.`);
    if (built) await hippo(inA, ['rules', 'build']);
    if (old) pageWith([[WALRUS, 'walrus-works']]);

    const said = await hippo(inA, ['rules', 'forget']);

    const gone = [
      ...(built ? [`Deleted your rule pages and their notes: ${pagesFile()}`] : []),
      ...(old ? [`Deleted your old page: ${file()}`] : []),
    ];
    expect(said).toBe(`${gone.join('\n')}\n`);
    expect([fs.existsSync(file()), fs.existsSync(pagesFile())]).toEqual([false, false]);
  });

  it.each([
    ['names the person', `${WALRUS} with Anouk`],
    ['does not name the person', WALRUS],
  ])('after a person delete, a build reads nothing that the older hippo read: its page %s', async (_name, rule) => {
    chat(home, `${rule}.`, 'Anouk broke the build.');
    pageWith([[rule, null]]);
    const store = await personFileStore(global, 'default');
    expect(cleanPersonFiles({ folder: global, tenantId: 'default', names: ['Anouk'], store }).left).toEqual([]);
    for (const at of [file(), pagesFile()]) expect.soft(fs.readFileSync(at, 'utf8'), at).not.toContain('Anouk');
    // A read time with no page is no build, so the chat still asks.
    await hippo(home, ['rules', 'off']);
    expect.soft(await told(home)).toBe(`hippo: ${NOTICE}`);

    minute = 24 * 60;
    chat(home, `${OTTER}.`);
    expect(await hippo(home, ['rules', 'build'])).toContain(stays());

    expect(prompts().join('\n')).toContain('otter');
    expect(prompts().filter((prompt) => /Anouk|walrus/.test(prompt))).toEqual([]);
    expect(await told(home)).toBe('');
  });
});
