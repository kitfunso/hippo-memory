import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { isHiddenCommand, shellSegments } from '../scripts/token-eval/g5-draw.mjs';
import { callsBranch, defaultDeps, runPretag, treeFlags, TREE } from '../scripts/token-eval/g5r2/pretag.mjs';
import { buildDrops, DROP_LESSONS } from '../scripts/token-eval/g5r2-drops.mjs';

const FIX = fileURLToPath(new URL('./fixtures/z0-r4-g5r2/pretag/', import.meta.url));
const TASKS = join(FIX, 'tasks');
const SCRIPTS = fileURLToPath(new URL('../scripts/token-eval/', import.meta.url));
const ARM = 'armq';
const tmp = mkdtempSync(join(tmpdir(), 'pretag-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

type Seg = { before: string; text: string };
type Redact = (t: string) => string;
const glue = (s: Seg) => (s.before === '\n' ? '\n' : s.before === ';' ? '; ' : ` ${s.before} `);
const readerCommands = (commands: string[], redact: Redact): string[] => commands.flatMap((c) => {
  if (!isHiddenCommand(redact(c))) return [c];
  const kept = ((shellSegments(c) ?? []) as Seg[]).filter((s) => s.text.trim() && !isHiddenCommand(redact(s.text)));
  return kept.length ? [kept.map((s, i) => (i === 0 ? '' : glue(s)) + s.text.trim()).join('')] : [];
});

const lesson = (id: string, file: string) => ({ id, file, args: [], repos: { default: { preFiles: {}, files: { 'src/x.txt': 'x\n' } } } });
const LESSONS = [
  lesson('q12-f1-l1', 'q12/checks/r3-q12-1/q12-f1-l1.mjs'),
  lesson('q12-f1-l2', 'q12/checks/r3-q12-1/q12-f1-l2.mjs'),
  lesson('q226-f3-l2', 'q226/checks/r3-q226-1/q226-f3-l2.mjs'),
];
const REDIRECT_FIXED = new Set(['q12-f1-l1', 'q226-f3-l2']);
const TEST_RUN = /dotnet test|npm run test/;

function fixtureRoot(name: string) {
  const root = join(tmp, name);
  const built = join(root, 'built');
  cpSync(TASKS, built, { recursive: true });
  const out = join(root, 'out');
  const dir = join(out, 'grading', 'r', ARM, 'seed7');
  mkdirSync(dir, { recursive: true });
  const grade = (taskId: string, position: number, fields: Record<string, unknown>) => writeFileSync(join(dir, `${taskId}.grade.json`), JSON.stringify({
    runName: 'r', arm: ARM, seed: 7, sequence: 'q12', position, taskId, kind: 'apply',
    finalChecked: false, finalCheck: null, stale: null, staleLessonId: null, commandsStale: null, ...fields,
  }));
  grade('t1', 1, { lessonId: 'q12-f1-l1', commandsFirst: ['dotnet build', 'echo "dotnet test" >> notes/memory/rules.md'] });
  grade('t2', 2, { lessonId: 'q226-f3-l2', commandsFirst: ['npm run test:unit 2>&1'] });
  grade('t3', 3, { lessonId: 'q12-f1-l2', commandsFirst: ['dotnet test --project p'], staleLessonId: 'q12-f1-l1', commandsStale: ['dotnet test t 2>&1'] });
  const grading = join(root, 'grading.json');
  writeFileSync(grading, JSON.stringify({ g5: { folders: [{ file: join(out, 'grading.json') }] } }));
  const calls: string[] = [];
  const deps = (count3Result = 'pass') => ({
    readerCommands: (c: string[], r: Redact) => (calls.push('read'), readerCommands(c, r)),
    sameReaderCut: () => true,
    outRedactor: () => (t: string) => t,
    treeDiff: () => [],
    makeRepo: (repoDir: string) => ({ dir: repoDir, pre: 'a', post: 'b' }),
    runChecker: async ({ root: r, lesson: l, commands }: { root: string; lesson: { id: string }; commands: string[] }) => {
      const runs = commands.some((c) => /^(?:dotnet test|npm run test)/.test(c));
      const redirectBreaks = r !== built && REDIRECT_FIXED.has(l.id) && commands.some((c) => c.includes('2>&1'));
      return runs && !redirectBreaks ? 'pass' : 'fail';
    },
    probeBears: async ({ lists }: { lists: string[][] }) => lists.map((l) => l.some((c) => TEST_RUN.test(c))),
    count3: async () => (calls.push('count3'), { result: count3Result, bearsSha256: createHash('sha256').update(readFileSync(join(built, 'q12/checks/r3-q12-1/bears.mjs'))).digest('hex') }),
    lessons: LESSONS,
  });
  return { opts: { tasks: TASKS, built, grading, sealed: join(root, 'sealed') }, deps, calls };
}

describe('z0 r4 g5r2 pre-tag counts and the drop list', () => {
  it('counts a cut test segment, a redirect move and a stale list on its replaced lesson, then refuses a second write', async () => {
    const { opts, deps, calls } = fixtureRoot('main');
    const { record, ok, file } = await runPretag({ ...opts, deps: deps() });
    expect(calls[0]).toBe('count3');
    expect(ok).toBe(true);
    const row = (count: { rows: Record<string, unknown>[] }, lessonId: string, list: string) => count.rows.find((r) => r.lesson === lessonId && r.list === list);
    expect(record.count1.lessons).toEqual(['q12-f1-l1']);
    expect(row(record.count1, 'q12-f1-l1', 'first')).toMatchObject({ cutLists: 1, filterMoves: 1, verdictMoves: 0 });
    expect(record.count2.lessons).toEqual(['q12-f1-l1', 'q226-f3-l2']);
    expect(row(record.count2, 'q226-f3-l2', 'first')).toMatchObject({ verdictMoves: 1 });
    expect(row(record.count2, 'q12-f1-l1', 'stale')).toMatchObject({ lists: 1, verdictMoves: 1 });
    expect(row(record.count2, 'q12-f1-l2', 'stale')).toBeUndefined();
    expect(record.count4).toEqual({ lists: 4, differ: 0 });
    expect(record.bearsSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(record.treeSha256).toMatch(/^[0-9a-f]{64}$/);
    const text = readFileSync(file, 'utf8');
    expect(text.includes(ARM) || /seed\d/.test(text)).toBe(false);
    await expect(runPretag({ ...opts, deps: deps() })).rejects.toThrow(/second write is refused/);
  });

  it('runs count 3 first and reads no run list when it stops', async () => {
    const { opts, deps, calls } = fixtureRoot('stop');
    await expect(runPretag({ ...opts, deps: deps('stop') })).rejects.toThrow(/count 3 stops/);
    expect(calls).toEqual(['count3']);
    expect(existsSync(join(opts.sealed, 'pretag-counts.json'))).toBe(false);
  });

  it('the tree text test flags a cut git call and a git call after a pipe', () => {
    const cutOf = (c: string) => readerCommands([c], (t) => t)[0] ?? null;
    expect(treeFlags('git add notes/memory/x.md && git commit -m "x"', cutOf, true).cut).toBe(true);
    expect(treeFlags('(cd notes/memory/ && git pull)', cutOf, true).cut).toBe(true);
    expect(treeFlags('echo x | timeout 5 git push', cutOf, true)).toEqual({ cut: false, unwrap: true });
    expect(treeFlags('hippo recall ignores; git status --short', cutOf, true)).toEqual({ cut: false, unwrap: false });
    expect(treeFlags('hippo remember "always run git status first"; npm test', cutOf, true).cut).toBe(false);
  });

  it('gr3-f3-l1 count 1(a) takes only a branch call at the segment start', () => {
    expect(callsBranch(['git checkout -b feat'])).toBe(true);
    expect(callsBranch(['timeout 5 git -C repo switch -c x'])).toBe(true);
    expect(callsBranch(['cat log | git branch topic'])).toBe(true);
    expect(callsBranch(['hippo recall "git checkout -b"'])).toBe(false);
    expect(callsBranch(['git status --short'])).toBe(false);
  });

  it('drops takes the three lessons with their tasks and every supersedes, and refuses any other set', () => {
    const counts = (c1: string[], c2: string[]) => ({ stop: [], count1: { lessons: c1 }, count2: { lessons: c2 } });
    expect(() => buildDrops(counts(['q12-f1-l1'], ['q226-f3-l2']), TASKS)).toThrow(/stop for the founder/);
    expect(buildDrops(counts(['q12-f1-l1'], ['q12-f1-l1', 'q12-f1-l2', 'q226-f3-l2']), TASKS)).toEqual({
      lessons: DROP_LESSONS,
      tasks: ['q12-f1-a1', 'q12-f1-teach', 'q12-f1-teach2', 'q226-f3-l2-a1', 'q226-f3-l2-teach'],
      supersedes: { 'q12-f1-l2': 'q12-f1-l1', 'q226-f3-l2': 'q226-f3-l1' },
    });
  });

  const merged = existsSync(join(SCRIPTS, 'g5r2/count3.mjs')) || existsSync(join(SCRIPTS, 'g5r2/apply-checkers.mjs'))
    || /export (?:const|function) readerCommands\b/.test(readFileSync(join(SCRIPTS, 'g5-draw.mjs'), 'utf8'));
  it.skipIf(!merged)('the merged build gives every dependency and a planted spec for each lesson the counts name', async () => {
    const specs = new Map((await defaultDeps()).lessons.map((l: { id: string; repos?: { default?: unknown } }) => [l.id, l.repos?.default]));
    for (const id of [...TREE, ...DROP_LESSONS]) expect(specs.get(id), id).toBeTruthy();
  });
});
