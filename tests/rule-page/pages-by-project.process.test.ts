// A rule that a person typed shows in the project where they typed it, and no model call holds the words
// of two projects: real commands, a real database and a fake `claude` that answers from its own prompt.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RulePage } from '../../src/domain/rule-page/page.js';
import { cleanPersonFiles } from '../../src/infra/files/person-files.js';
import { personFileStore } from '../../src/surface/open-store.js';
import { fakeClaudeAnswers, fakeClaudeOnPath, type FakeAnswer } from '../_helpers/fake-claude.js';
import { makeRoot } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';

const WALRUS = 'From now on always run the walrus sandbox before a release';
const HERON = 'From now on always run the heron linter before a commit';
const OTTER = 'From now on always write the otter dates in full';
const BADGER = 'From now on always sort the badger list by name';
const REBUILD = 'rules now show only in the project where you said them. Build your pages again: hippo rules build';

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
  dir = fs.realpathSync(makeRoot('pages', { init: false }));
  home = folder('home');
  global = makeRoot('pages-global');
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

  it('takes a page of an older hippo apart, and the next build brings a mixed line back to each project', async () => {
    const at = '2026-12-02T10:00:00.000Z';
    const rules = ['Walrus one.', 'Heron one.', 'Walrus two.', 'Heron two.'];
    const notes = rules.map((rule, i) => ({
      id: i + 1,
      rule,
      applies: 'always',
      at,
      project: rule.startsWith('Walrus') ? 'walrus-works' : 'heron-house',
      quote: rule,
    }));
    const lines = [
      { n: 1, text: 'Walrus one.', project: null, from: [1] },
      { n: 2, text: 'Heron one.', project: null, from: [2] },
      { n: 3, text: 'Walrus two and heron two.', project: null, from: [3, 4] },
    ];
    const page = { builtAt: at, joinedTo: at, lines };
    oldPage({ readTo: at, nextId: 5, notes, page, dropped: [] });
    const shown = async (cwd: string): Promise<string[]> => (await atStart(cwd)).match(/^- .+$/gm) ?? [];
    const told = async (cwd: string) => (await hookJson(cwd, ['session-rules'])).systemMessage;

    expect(await shown(inA)).toEqual(['- Walrus one.']);
    expect(await shown(inB)).toEqual(['- Heron one.']);
    expect(await shown(home)).toEqual([]);
    for (const cwd of [inA, inB]) expect.soft(await told(cwd), cwd).toBe(`hippo: ${REBUILD}`);

    await hippo(inA, ['rules', 'build']);
    for (const cwd of [inA, inB]) expect.soft(await told(cwd), cwd).toBeUndefined();
    expect(await shown(inA)).toEqual(['- Walrus one.', '- Walrus two.']);
    expect(await shown(inB)).toEqual(['- Heron one.', '- Heron two.']);
    expect(await shown(home)).toEqual([]);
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

  it('shows a note of an older page with no project nowhere until a build, and tells the person', async () => {
    const at = '2026-12-02T10:00:00.000Z';
    const notes = [{ id: 1, rule: WALRUS, applies: 'always', at, project: null, quote: WALRUS }];
    const lines = [{ n: 1, text: WALRUS, project: null, from: [1] }];
    oldPage({ readTo: at, nextId: 2, notes, page: { builtAt: at, joinedTo: at, lines }, dropped: [] });
    chat(inA, `${WALRUS}.`);
    chat(inB, `${WALRUS}.`);
    for (const cwd of [home, inA, inB]) {
      const start = await hookJson(cwd, ['session-rules']);
      expect.soft(JSON.stringify(start), cwd).not.toContain('walrus');
      expect.soft(start.systemMessage, cwd).toBe(`hippo: ${REBUILD}`);
    }
    expect.soft((await hippo(inA, ['rules'])).split('\n')).toContain(REBUILD);
    // The two settings that stop the reminder of an old page stop this line too.
    const config = path.join(global, 'config.json');
    for (const off of [{ capture: { userMessages: false } }, { pinnedInject: { enabled: false } }]) {
      fs.writeFileSync(config, JSON.stringify(off));
      expect.soft((await hookJson(home, ['session-rules'])).systemMessage).toBeUndefined();
    }
    fs.rmSync(config);

    await hippo(inA, ['rules', 'build']);
    for (const cwd of [inA, inB]) expect.soft(await atStart(cwd), cwd).toContain('walrus');
    expect.soft(await atStart(home)).not.toContain('walrus');
    expect.soft((await hookJson(inA, ['session-rules'])).systemMessage).toBeUndefined();
    expect.soft(await hippo(inA, ['rules'])).not.toContain(REBUILD);
  });

  it.each([
    ['names the person', `${WALRUS} with Anouk`],
    ['does not name the person', WALRUS],
  ])('after a person delete, no build reads an old message again: the older page %s', async (_name, rule) => {
    chat(home, `${rule}.`, 'Anouk broke the build.');
    const at = '2026-12-02T10:00:00.000Z';
    const notes = [{ id: 1, rule, applies: 'always', at, project: null, quote: rule }];
    const lines = [{ n: 1, text: rule, project: null, from: [1] }];
    oldPage({ readTo: at, nextId: 2, notes, page: { builtAt: at, joinedTo: at, lines }, dropped: [] });
    const store = await personFileStore(global, 'default');
    expect(cleanPersonFiles({ folder: global, tenantId: 'default', names: ['Anouk'], store }).left).toEqual([]);
    expect((await hookJson(home, ['session-rules'])).systemMessage).toBe(`hippo: ${REBUILD}`);

    minute = 24 * 60;
    chat(home, `${OTTER}.`);
    await hippo(home, ['rules', 'build']);
    expect(prompts().join('\n')).toContain('otter');
    expect(prompts().filter((prompt) => prompt.includes('Anouk'))).toEqual([]);
    expect(fs.readFileSync(path.join(global, 'rule-page.json'), 'utf8')).not.toContain('Anouk');
  });

  it.each([
    ['stays off, as no note is later', '2026-12-02T10:00:00.000Z', false],
    ['comes back, as a later note states it', '2026-11-30T10:00:00.000Z', true],
  ])('a line taken off an older page: no call of another project holds it, and it %s', async (_name, at, back) => {
    const read = '2026-12-01T09:00:00.000Z';
    const taken = 'Walrus tusks stay in the freezer.';
    const notes = [{ id: 2, rule: HERON, applies: 'always', at: read, project: 'heron-house', quote: HERON }];
    const page = { builtAt: read, joinedTo: read, lines: [{ n: 2, text: HERON, project: null, from: [2] }] };
    oldPage({ readTo: read, nextId: 3, notes, page, dropped: [{ text: taken, at }] });
    chat(inB, `${BADGER}.`);
    await hippo(inB, ['rules', 'build']);
    expect(prompts()).not.toEqual([]);
    expect.soft(prompts().filter((prompt) => /tusks|freezer/.test(prompt))).toEqual([]);

    // The model says the sentence for this project by itself.
    chat(inB, `${OTTER}.`);
    joinSays([{ rule: taken, from: [1] }]);
    await hippo(inB, ['rules', 'build']);
    expect((await atStart(inB)).includes(taken)).toBe(back);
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

  it('keeps two deleted folders of one name on two pages', async () => {
    chat(path.join(dir, 'old', 'api'), 'Walrus one rule.');
    chat(path.join(dir, 'new', 'api'), 'Heron one rule.');
    await hippo(inA, ['rules', 'build', '--deleted-folders']);
    const all = await hippo(inA, ['rules', '--all']);
    expect(all).toContain('old/api (deleted folder)');
    expect(all).toContain('new/api (deleted folder)');
  });

  it('uses no number of a taken-off line again when an older page has no line left', async () => {
    const at = '2026-12-01T09:00:00.000Z';
    const dropped = ['Heron one.', 'Heron two.'].map((text) => ({ text, at }));
    oldPage({ readTo: at, nextId: 3, notes: [], page: { builtAt: at, joinedTo: at, lines: [] }, dropped });
    chat(inA, 'Walrus one rule.');
    await hippo(inA, ['rules', 'build']);
    expect(numbered(await hippo(inA, ['rules']))).toEqual([[3, 'Walrus one rule.']]);
  });
});
