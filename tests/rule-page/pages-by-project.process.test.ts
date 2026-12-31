// A rule that a person typed shows in the project where they typed it, and no model call holds the words
// of two projects: real commands, a real database and a fake `claude` that answers from its own prompt.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeClaudeAnswers, fakeClaudeOnPath, type FakeAnswer } from '../_helpers/fake-claude.js';
import { makeRoot } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';

const WALRUS = 'From now on always run the walrus sandbox before a release';
const HERON = 'From now on always run the heron linter before a commit';
const OTTER = 'From now on always write the otter dates in full';
const BADGER = 'From now on always sort the badger list by name';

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

async function hook(cwd: string, args: string[]): Promise<string> {
  const input = JSON.stringify({
    session_id: `reader-${++sessions}`,
    prompt: 'walrus sandbox, heron linter, otter dates, badger list',
  });
  const out = await hippo(cwd, args, input);
  // A call with only a reminder to say carries no context.
  return out === '' ? '' : (JSON.parse(out).hookSpecificOutput?.additionalContext ?? '');
}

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
    const old = { version: 1, readTo: at, nextId: 5, notes, page, dropped: [] };
    fs.writeFileSync(path.join(global, 'rule-page.json'), JSON.stringify(old));
    const shown = async (cwd: string): Promise<string[]> => (await atStart(cwd)).match(/^- .+$/gm) ?? [];

    expect(await shown(inA)).toEqual(['- Walrus one.']);
    expect(await shown(inB)).toEqual(['- Heron one.']);
    expect(await shown(home)).toEqual([]);

    await hippo(inA, ['rules', 'build']);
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
});
