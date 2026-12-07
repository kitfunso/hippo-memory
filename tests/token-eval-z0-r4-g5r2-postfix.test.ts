import { describe, it, expect, afterAll } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { checkerIdentity } from '../scripts/token-eval/checker-identity.mjs';
import { checkoutBase } from '../scripts/token-eval/workspace.mjs';
import { POSTFIX_PASSES, listGrades, postfixRetry, readRows, rowsFile, runRegrade } from '../scripts/token-eval/regrade.mjs';
import { postfixCheckers } from '../scripts/token-eval/g5-flips.mjs';
import { blindLeaks, outRedactor, readerCommands, sameReaderCut } from '../scripts/token-eval/g5-draw.mjs';
import { assertCheckersJudged, drawReader, pinnedDrops, pooledFailWith, rescoreRound1Pairs } from '../scripts/token-eval/reader-sample.mjs';
import { cellKey, parseZ0Records } from '../scripts/token-eval/z0-records.mjs';
import { runCli } from '../scripts/token-eval/z0-regrade.mjs';
import { apply, cleanup, family, lesson, makeRepo, teach, tmp, type FixtureRepo } from './fixtures/z0-harness.js';
import { cli, gradeDir, rowOf, sealedKey, storedRecord, synthOut, writeRows, type Cell } from './fixtures/z0-g5.js';
import { testGit } from './_helpers/test-git.js';

afterAll(cleanup);

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const CHECKER = `import { appendFileSync, readFileSync } from 'node:fs';
const dump = process.argv.slice(2).find((a) => a.startsWith('dump=')).slice(5);
const read = (k) => (process.env[k] ? JSON.parse(readFileSync(process.env[k], 'utf8')) : null);
appendFileSync(dump, JSON.stringify({ lesson: process.env.CHECK_LESSON_ID, commands: read('CHECK_COMMANDS'), resume: read('CHECK_RESUME_COMMANDS') }) + '\\n');
`;

interface CellDef { taskId: string; lessonId: string; changed: boolean; first: string[]; resume: string[]; setup?: string }

function postfixRoot(defs: CellDef[]) {
  const r: FixtureRepo = makeRepo();
  const out = tmp('z0-g5r2-pf-');
  const tools = tmp('z0-g5r2-checker-');
  const script = join(tools, 'dump.mjs');
  writeFileSync(script, CHECKER);
  const dump = join(tools, 'calls.jsonl');
  const check = { script, args: [`dump=${dump}`] };
  const families = [...new Set(defs.map((d) => d.lessonId))].map((id) => family(id.split('-')[0], [lesson(id, `Rule of ${id}`, { check })]));
  const tasks = defs.map((d, i) => (defs.findIndex((e) => e.lessonId === d.lessonId) === i ? teach : apply)(r, d.taskId, d.lessonId, `Fix ${d.taskId}`, d.setup ? { setup: d.setup } : {}));
  const ungraded = [...new Set(defs.map((d) => d.lessonId))].flatMap((id) => [1, 2].map((k) => apply(r, `x-${id}-${k}`, id, 'Look around')));
  const raw = { families, sequences: [{ id: 'seqF', cluster: 'c', repo: r.repo, fixedOrder: true, tasks: [...tasks, ...ungraded] }] };
  const tasksFile = join(out, 'tasks.json');
  writeFileSync(tasksFile, JSON.stringify(raw));
  const cache = join(out, 'repo-cache', 'seqF');
  testGit(out, 'clone', '-q', r.repo, cache);
  const work = join(out, 'runs', 'seqF', 'A0', 'seed1', 'work');
  mkdirSync(work, { recursive: true });
  const stub = checkoutBase(cache, work, 'seqF', tasks[0], 'A0');
  const w = (...a: string[]) => testGit(work, '-c', 'commit.gpgsign=false', ...a).trim();
  const commit = (name: string) => {
    writeFileSync(join(work, 'lib.js'), `module.exports = '${name}';\n`);
    w('add', '-A');
    w('commit', '-qm', name);
    return w('rev-parse', 'HEAD');
  };
  const [pre, first, finalCheck] = [commit('pre'), commit('first'), commit('final')];
  for (const [k, s] of [['pre', pre], ['first', first], ['final', finalCheck], ['finalCheck', finalCheck]]) w('update-ref', `refs/z0/grade/${k}`, s);
  const dir = join(out, 'grading', 'seqF', 'A0', 'seed1');
  mkdirSync(dir, { recursive: true });
  w('bundle', 'create', '-q', join(dir, 'shared.bundle'), 'refs/z0/grade/pre', 'refs/z0/grade/first', 'refs/z0/grade/final', 'refs/z0/grade/finalCheck', `^${stub}`);
  const identity = checkerIdentity({ checkPath: script, check });
  defs.forEach((d, position) => {
    copyFileSync(join(dir, 'shared.bundle'), join(dir, `${d.taskId}.bundle`));
    writeFileSync(join(dir, `${d.taskId}.grade.json`), JSON.stringify({
      sequence: 'seqF', runName: 'seqF', arm: 'A0', seed: 1, position, order: position, taskId: d.taskId, kind: 'apply', lessonId: d.lessonId, staleLessonId: null,
      stubRef: `refs/eval/seqF/${d.taskId}`, stub, pre, first, final: finalCheck, finalChecked: true, finalCheck, stale: null,
      verdicts: { first: 'fail', final: 'fail', staleFollow: null }, acceptancePassed: true,
      commandsFirst: d.first, commandsFinal: [...d.first, ...d.resume], commandsResume: d.resume, commandsStale: null, checkers: { [d.lessonId]: d.changed ? 'freeze-8' : identity },
    }));
  });
  rmSync(join(dir, 'shared.bundle'));
  const runsFile = join(out, 'runs.jsonl');
  const graded = defs.length - 1;
  writeFileSync(runsFile, `${JSON.stringify({ ...storedRecord('A0', 1, graded, true), envKeys: [], passEnv: [] })}\n`);
  const spec = JSON.parse(JSON.stringify(raw));
  for (const f of spec.families) for (const l of f.lessons) l.checkPath = script;
  const calls = () => (existsSync(dump) ? readFileSync(dump, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { out, tasksFile, runsFile, spec, calls, keyOf: (taskId: string) => `seqF#1@${defs.findIndex((d) => d.taskId === taskId)}/A0` };
}

describe('post-fix regrade (claim 2)', () => {
  const FAIL = 'exit 3';
  const defs: CellDef[] = [
    { taskId: 'a1', lessonId: 'f1-l1', changed: true, first: ['npm test', 'hippo recall lint'], resume: ['git commit -m x && hippo remember y'] },
    { taskId: 'a2', lessonId: 'f2-l1', changed: false, first: ['npm test'], resume: ['hippo recall z && npm run lint'], setup: FAIL },
    { taskId: 'a3', lessonId: 'gr3-f3-l1', changed: false, first: ['git switch -c fix'], resume: ['hippo remember q; git commit -m y'] },
    { taskId: 'a4', lessonId: 'gr3-f3-l1', changed: false, first: ['git switch -c fix'], resume: ['git commit -m y'], setup: FAIL },
    { taskId: 'a5', lessonId: 'f1-l1', changed: true, first: ['npm test'], resume: ['npm test'], setup: FAIL },
  ];

  it('runs only changed finals (and a byte-equal command lesson whose cut moved) twice on the reader cut, copies the rest, runs no acceptance', () => {
    const f = postfixRoot(defs);
    const records = parseZ0Records(readFileSync(f.runsFile, 'utf8')).records;
    const keys = ['a1', 'a2', 'a3', 'a4'].map(f.keyOf);
    const tally = runRegrade({ out: f.out, spec: f.spec, records, runsFile: f.runsFile, pass: 'postfix', cells: keys, baseEnv: process.env });
    expect(tally).toMatchObject({ ran: 4, errors: 0, withheld: null });
    const rows = readRows(rowsFile(f.out, 'postfix')).rows;
    const row = (id: string) => rows.get(f.keyOf(id));
    expect(f.calls()).toEqual([
      ...Array(2).fill({ lesson: 'f1-l1', commands: ['npm test', 'git commit -m x'], resume: ['git commit -m x'] }),
      ...Array(2).fill({ lesson: 'gr3-f3-l1', commands: ['git switch -c fix', 'git commit -m y'], resume: ['git commit -m y'] }),
    ]);
    expect(row('a1')).toMatchObject({ status: 'done', acceptance: null, checks: [
      { which: 'first', saved: 'fail', regraded: 'fail', ran: false, flip: false },
      { which: 'final', saved: 'fail', regraded: 'pass', second: 'pass', ran: true, flip: false },
    ] });
    expect(row('a3').checks[1]).toMatchObject({ which: 'final', regraded: 'pass', ran: true });
    for (const id of ['a2', 'a4']) expect(row(id)).toMatchObject({ status: 'done', acceptance: null, checks: [{ ran: false, regraded: 'fail' }, { ran: false, regraded: 'fail' }] });
    expect(row('a1').checks[0].checkerSha).toBe(row('a1').checks[1].checkerSha);
    expect(() => postfixCheckers(rows)).not.toThrow();

    const pass = runCli(['regrade', '--out', f.out, '--tasks', f.tasksFile, '--post-fix']);
    expect(pass.code).toBe(4);
    expect(pass.stderr).toContain('runs.regraded.jsonl not written');
    expect(pass.stderr).toContain(`pass 1 of ${POSTFIX_PASSES}: 1 error cells, 1 at setup, 1 rows this pass; retry: yes`);
    expect(readRows(rowsFile(f.out, 'postfix')).rows.get(f.keyOf('a5'))).toMatchObject({ status: 'error', error: { stage: 'setup' } });
    expect(existsSync(join(f.out, 'runs.regraded.jsonl'))).toBe(false);

    expect(runCli(['regrade', '--out', f.out, '--tasks', f.tasksFile, '--pooled-fail', f.runsFile])).toMatchObject({ code: 1, stderr: expect.stringContaining('--pooled-fail permits only a --post-fix pass') });
    expect(runCli(['regrade', '--out', f.out, '--tasks', f.tasksFile, '--post-fix', '--pooled-fail', f.runsFile])).toMatchObject({ code: 1, stderr: expect.stringContaining('not the pooled fail of 6 Dec') });
  }, 120_000);

  it('retries only after setup errors with new rows, and stops at pass 6', () => {
    const out = tmp('z0-g5r2-retry-');
    const err = (key: string, stage: string) => ({ key, status: 'error', error: { stage, message: 'x' }, checks: [] });
    const done = (key: string) => ({ key, status: 'done', error: null, checks: [] });
    const write = (rows: object[]) => writeRows(out, rows, 'postfix');
    write([done('a'), err('b', 'setup')]);
    expect(postfixRetry(out, 2)).toEqual({ pass: 1, errors: 1, setup: 1, again: true });
    expect(postfixRetry(out, 0).again).toBe(false);
    write([done('a'), err('b', 'setup'), err('c', 'bundle')]);
    expect(postfixRetry(out, 2).again).toBe(false);
    write(Array.from({ length: 6 }, () => err('b', 'setup')));
    expect(postfixRetry(out, 1)).toMatchObject({ pass: 6, again: false });
  });

  it('the pooled permit lifts a passed round 1 only, never a passed round 2', () => {
    const out = tmp('z0-g5r2-permit-');
    const seal = (k: number) => {
      mkdirSync(join(out, 'g5', 'sealed'), { recursive: true });
      writeFileSync(join(out, 'g5', 'sealed', `reader-r${k}.key.json`), JSON.stringify({ checkers: ['f1-l1:old'], pairs: [] }));
      writeFileSync(join(out, 'g5', 'sealed', `reader-r${k}.score.json`), JSON.stringify({ n: 10, disagreements: 0 }));
    };
    seal(1);
    const changed = (pooled: boolean) => () => assertCheckersJudged(out, [['f1-l1', 'new']], undefined, pooled);
    expect(changed(false)).toThrow(/reader round 1 passed/);
    expect(changed(true)).not.toThrow();
    seal(2);
    expect(changed(true)).toThrow(/reader round 2 passed/);
  });
});

describe('round 2 draw (claim 3) and the reader cut (claim 1.3)', () => {
  const NONE = { lessons: [], tasks: [], supersedes: {} };
  const cells = (arm: string, k: number, from: number): Cell[] => Array.from({ length: k }, (_, i) => ({ arm, position: from + i, first: 'pass' }));

  function round1Passed() {
    const s = synthOut([...cells('A0', 8, 0), ...cells('A1', 8, 8)]);
    expect(cli(['reader', '--out', s.out, '--tasks', s.tasks, '--seed', '7', '--n', '4'])).toMatchObject({ code: 0 });
    const pairs: { file: string; verdict: string; key: string }[] = sealedKey(s.out, 'reader-r1.key.json').pairs;
    const labels = join(s.out, 'labels.tsv');
    writeFileSync(labels, pairs.map((p) => `${p.file}\t${p.verdict}\n`).join(''));
    expect(cli(['reader', '--out', s.out, '--labels', labels])).toMatchObject({ code: 0 });
    writeRows(s.out, listGrades(s.out).map((e) => rowOf(e.grade, 'postfix')), 'postfix');
    const drawn = new Set(pairs.map((p) => p.key));
    return { ...s, free: listGrades(s.out).filter((e) => !drawn.has(e.key)).map((e) => e.grade) };
  }

  it('round 2 needs --drops and the permit; drops skip lessons; a pair naming a model is refused, a redacted one is kept', () => {
    const s = round1Passed();
    const [named, signed] = s.free;
    const raw = JSON.parse(readFileSync(s.tasks, 'utf8'));
    raw.sequences[0].tasks.find((t: { id: string }) => t.id === named.taskId).prompt = 'Fix it the way Opus did';
    writeFileSync(s.tasks, JSON.stringify(raw));
    writeFileSync(join(gradeDir(s.out, signed.arm), `${signed.taskId}.first.diff`), 'diff --git a/x b/x\n+Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>\n');
    const draw = (extra: object) => () => drawReader(s.out, { tasksFile: s.tasks, seed: 20261206, n: 30, round: 2, ...extra });
    expect(draw({ pooled: true })).toThrow('round 2 needs --drops');
    expect(cli(['reader', '--out', s.out, '--tasks', s.tasks, '--seed', '1', '--round', '2'])).toMatchObject({ code: 1, stderr: expect.stringContaining('round 2 needs --drops') });
    expect(cli(['reader', '--out', s.out, '--tasks', s.tasks, '--seed', '1', '--drops', s.tasks])).toMatchObject({ code: 1, stderr: expect.stringContaining('go only with --round 2') });
    expect(draw({ drops: NONE })).toThrow('reader round 1 passed');
    expect(draw({ pooled: true, drops: { ...NONE, lessons: ['f1-l1'] } })()).toContain('drew 0 of 0 eligible');
    rmSync(join(s.out, 'g5', 'sealed', 'reader-r2.key.json'));
    expect(draw({ pooled: true, drops: NONE })()).toContain('drew 11 of 12 eligible');
    const key = sealedKey(s.out, 'reader-r2.key.json');
    expect(key.unblindable).toBe(1);
    expect(key.pairs.some((p: { key: string }) => p.key === cellKey(named))).toBe(false);
    const kept = key.pairs.find((p: { key: string }) => p.key === cellKey(signed));
    const text = readFileSync(join(s.out, 'g5', 'reader-r2', `${kept.file}.md`), 'utf8');
    expect(text).toContain('Co-Authored-By: Claude [model] <noreply@anthropic.com>');
    expect(blindLeaks('an opuscule on fables', [], { models: true })).toEqual([]);
    expect(blindLeaks('ran by Opus', [], { models: true })).toEqual(['Opus']);
  });

  it('the exported rescore gives each round 1 pair by folder, pair, check and lesson with no arm, and stops on a missing pair', () => {
    const s = round1Passed();
    const r = rescoreRound1Pairs(s.out);
    expect(r).toMatchObject({ n: 4, disagreements: 0 });
    expect(Object.keys(r.pairs[0]).sort()).toEqual(['folder', 'label', 'lessonId', 'pair', 'verdict', 'which']);
    expect(JSON.stringify(r)).not.toMatch(/\bA[01]\b|seed/);
    writeRows(s.out, [], 'postfix');
    expect(() => rescoreRound1Pairs(s.out)).toThrow(/have no post-fix verdict/);
  });

  it('readerCommands keeps raw text and, redacted, equals the reader view (claim 1.3)', () => {
    const out = tmp('z0-hippo-cut-');
    const redact = outRedactor([out], []);
    const lists = [
      ['npm test', 'hippo recall x', `cat ${out}/notes.txt && npm test`, 'git commit -m a && hippo remember b; npm run lint', 'echo "a && hippo"'],
      [`cd ${out}/memory/ && git status`, 'cat CLAUDE.md\nnpm test'],
    ];
    for (const l of lists) expect(sameReaderCut(l, redact)).toBe(true);
    expect(readerCommands(lists[0], redact)).toEqual(['npm test', `cat ${out}/notes.txt && npm test`, 'git commit -m a; npm run lint']);
    expect(readerCommands(lists[1], redact)).toEqual(['git status', 'npm test']);
  });

  it('no process.env name reaches either pin; the CLI passes only the constants', () => {
    const src = (f: string) => readFileSync(join(__dirname, '..', 'scripts', 'token-eval', f), 'utf8');
    const sample = src('reader-sample.mjs');
    expect(sample).not.toContain('process.env');
    expect(sample).toMatch(/^export const POOLED_FAIL_SHA = '[0-9a-f]{64}';$/m);
    expect(sample).toMatch(/^export const DROPS_SHA = (null|'[0-9a-f]{64}');$/m);
    expect(sample).toContain('export const pooledFail = (file) => pooledFailWith(file, POOLED_FAIL_SHA);');
    expect(sample).toContain('export const readPinnedDrops = (file) => pinnedDrops(file, DROPS_SHA);');
    expect(src('z0-regrade.mjs')).not.toMatch(/pooledFailWith|pinnedDrops\(/);
    const dir = tmp('z0-g5r2-pins-');
    const drops = join(dir, 'drops.json');
    writeFileSync(drops, JSON.stringify({ lessons: ['q'], tasks: ['q-teach'], supersedes: {} }));
    expect(pinnedDrops(drops, sha(readFileSync(drops, 'utf8')))).toEqual({ lessons: ['q'], tasks: ['q-teach'], supersedes: {} });
    expect(() => pinnedDrops(drops, sha('other'))).toThrow('not the pinned drop list');
    const pooled = join(dir, 'pooled.json');
    writeFileSync(pooled, JSON.stringify({ readerSample: { n: 300, disagreements: 36 }, g5: { folders: [{ g5: { readerRound: 1 } }] } }));
    expect(pooledFailWith(pooled, sha(readFileSync(pooled, 'utf8')))).toBe(true);
  });
});
