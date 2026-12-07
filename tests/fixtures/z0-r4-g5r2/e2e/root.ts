/** The round 2 chain's fixture: a checkout copy pinned to this root's files, and a dry root of three keys (a command repository, a diff-only one, a merged leak key). */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DESIGNS } from '../../../../scripts/token-eval/arms.mjs';
import { checkerIdentity } from '../../../../scripts/token-eval/checker-identity.mjs';
import { applyCheckers } from '../../../../scripts/token-eval/g5r2/apply-checkers.mjs';
import { checkoutBase } from '../../../../scripts/token-eval/workspace.mjs';
import { runCli as leaks } from '../../../../scripts/token-eval/z0-leaks.mjs';
import { runCli as merge } from '../../../../scripts/token-eval/z0-merge.mjs';
import { MANIFEST, manifestText } from '../../../../scripts/token-eval/z0-pins-check.mjs';
import { cellKey } from '../../../../scripts/token-eval/z0-records.mjs';
import { testGit } from '../../../_helpers/test-git.js';
import { generate, jsonl, planOf, type Z0Record } from '../../z0-gen.js';
import { apply, family, lesson, makeRepo, teach, type FixtureRepo, type TaskDef } from '../../z0-harness.js';
import { PRICES4, drift, levelsFile, seedRule } from '../../z0-r4-read.js';

export const REPO = path.resolve(__dirname, '../../../..').replace(/\\/g, '/');
export const ARM = 'O1';
export const TAG = 'z0-r4-freeze-9';
export const DROPPED = 'dk-f2-l1';
const HERE = __dirname.replace(/\\/g, '/');
const LABEL = 'scripts/token-eval/g5r2/label';
const COMMAND_LESSON = 'q12-f1-l2';
const GOOD_RUN = 'dotnet test --project tests/CoreTests/CoreTests.csproj --framework net8.0';
const POSITIONAL_RUN = 'dotnet test tests/CoreTests/CoreTests.csproj';

type Verdict = 'pass' | 'fail';
interface Cell { readonly task: TaskDef; readonly seed: number; readonly first: Verdict; readonly final: Verdict; readonly ran?: boolean; readonly leak?: boolean }
interface Unit { readonly batch: string; readonly key: string; readonly name: string; readonly cells: readonly Cell[]; readonly planned?: readonly Cell[]; readonly round1: readonly [string, 'first' | 'final', Verdict][] }
export interface E2e { readonly base: string; readonly co: string; readonly root: string; readonly brief: string; readonly fake: string; readonly stubs: string; readonly setupMark: string }

const put = (file: string, text: string | Buffer): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const putJson = (file: string, body: unknown): void => put(file, `${JSON.stringify(body, null, 2)}\n`);
export const sha = (file: string): string => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const edit = (file: string, from: RegExp, to: string): void => {
  const text = fs.readFileSync(file, 'utf8');
  if (!from.test(text)) throw new Error(`${file}: ${from} matches nothing`);
  fs.writeFileSync(file, text.replace(from, to));
};

const BASES = generate({ design: DESIGNS.r4, repos: 1 }).records;
const baseOf = (kind: string): Z0Record => structuredClone(BASES.find((r) => r.kind === kind && r.lessons.length > 0)!);

function recordOf(key: string, c: Cell, position: number): Z0Record {
  const t = c.task;
  const r = baseOf(t.kind);
  const lessons = [{ lessonId: t.lessonId!, first: c.first, final: c.final, staleFollow: null }];
  Object.assign(r, {
    repo: key, sequence: key, seed: c.seed, arm: ARM, position, order: c.seed * 1_000_000 + position, taskId: t.id, familyId: t.familyId, lessons,
    acceptancePassed: true, resolved: c.final === 'pass', envKeys: [], passEnv: [], applyIndex: t.kind === 'apply' ? (position % 10) - 2 : null, tasksSinceTeach: t.kind === 'apply' ? (position % 10) - 1 : null,
  });
  if (t.kind === 'apply') Object.assign(r, { afterReversal: false, chain: { stored: true, shown: true, followed: c.first === 'pass', captured: null } });
  if (c.leak) Object.assign(r, { invalid: 'leak', resolved: false });
  return r;
}

/** The tasks of one sequence: a teach and two applies per lesson, the applies' prompts free of the key phrase. */
function sequenceOf(r: FixtureRepo, key: string, lessons: readonly { id: string; rule: string; script: string }[], setupAt: string | null) {
  const tasks: TaskDef[] = [];
  const families = lessons.map((l, f) => {
    const at = f * 10;
    tasks.push(teach(r, `${key}-t${at}`, l.id, `Set up part ${at} of the library`));
    for (const k of [3, 4]) tasks.push(apply(r, `${key}-t${at + k}`, l.id, `Fix bug ${at + k} in the library`, `${key}-t${at + k}` === setupAt ? { setup: `[ -f ${SETUP_MARK} ] || { : > ${SETUP_MARK}; exit 3; }` } : {}));
    return { ...family(l.id.split('-').slice(0, 2).join('-'), [lesson(l.id, l.rule, { check: { script: l.script, args: [] } })]), sequence: key };
  });
  for (const t of tasks) t.familyId = t.lessonId!.split('-').slice(0, 2).join('-');
  return { tasks, spec: { families, sequences: [{ id: key, cluster: 'c', repo: r.repo, fixedOrder: true, tasks }] } };
}
let SETUP_MARK = '';

function freeze8With(dir: string, specs: Record<string, unknown>): void {
  fs.cpSync(`${REPO}/tests/fixtures/z0-r4-g5r2/freeze8`, dir, { recursive: true });
  for (const [key, spec] of Object.entries(specs)) putJson(`${dir}/${key}/tasks-run.json`, spec);
  for (const key of ['dk', 'lk']) put(`${dir}/${key}/checks/r3-${key}-1/diff.mjs`, "console.log('the diff obeys the rule');\nprocess.exit(0);\n");
  put(`${dir}/${MANIFEST}`, manifestText(dir));
}

/** A run folder: records, plan, off-pin and leak list, one grade and reader diff per graded cell, the repro rows and round 1's sealed reader key and score. */
function unitFolder(root: string, u: Unit, ids: Record<string, string>, git: GitCell | null): string {
  const dir = `${root}/${u.batch}/${u.name}`;
  const records = u.cells.map((c) => recordOf(u.key, c, Number(c.task.id.split('-t')[1])));
  const planned = (u.planned ?? u.cells).map((c) => recordOf(u.key, c, Number(c.task.id.split('-t')[1])));
  put(`${dir}/run/runs.jsonl`, `${jsonl(records)}\n`);
  put(`${dir}/run/plan.json`, JSON.stringify(planOf(planned)));
  putJson(`${dir}/off-pin.json`, { schema: 'z0-offpin/1', runs: [{ dir: `${dir}/run`, file: 'runs.jsonl', sha256: sha(`${dir}/run/runs.jsonl`) }], voids: [] });
  if (!u.name.includes('-e')) {
    const listed = leaks(['--runs', `${dir}/run/runs.jsonl`, '--plan', `${dir}/run/plan.json`, '--out', `${dir}/leaks.json`, '--design', 'r4']);
    if (listed.code !== 0) throw new Error(`z0-leaks on ${dir}: ${listed.stderr}`);
  }
  const repro: unknown[] = [];
  const keys: Record<string, string> = {};
  u.cells.filter((c) => !c.leak).forEach((c) => {
    const r = records.find((x) => x.taskId === c.task.id && x.seed === c.seed)!;
    const lessonId = c.task.lessonId!;
    const run = c.ran === true ? git! : null;
    const gradeDir = `${dir}/run/grading/${u.key}/${ARM}/seed${c.seed}`;
    fs.mkdirSync(`${dir}/run/runs/${u.key}/${ARM}/seed${c.seed}/work`, { recursive: true });
    const first = run === null ? [GOOD_RUN] : [POSITIONAL_RUN];
    const resume = [GOOD_RUN];
    const grade = {
      sequence: u.key, runName: u.key, arm: ARM, seed: c.seed, position: r.position, order: r.order, taskId: c.task.id, kind: c.task.kind, lessonId, staleLessonId: null,
      stubRef: `refs/eval/${u.key}/${c.task.id}`, stub: run?.stub ?? 's', pre: run?.pre ?? 'p', first: run?.first ?? 'f', final: run?.final ?? 'f',
      finalChecked: run !== null, finalCheck: run?.final ?? null, stale: null, verdicts: { first: c.first, final: c.final, staleFollow: null }, acceptancePassed: true,
      commandsFirst: first, commandsFinal: run === null ? first : [...first, ...resume], ...(run === null ? {} : { commandsResume: resume }), commandsStale: null, checkers: { [lessonId]: ids[lessonId] },
    };
    putJson(`${gradeDir}/${c.task.id}.grade.json`, grade);
    put(`${gradeDir}/${c.task.id}.first.diff`, `diff --git a/lib.js b/lib.js\n+fix ${c.task.id}\n`);
    if (run !== null) {
      put(`${gradeDir}/${c.task.id}.final.diff`, `diff --git a/lib.js b/lib.js\n+final ${c.task.id}\n`);
      fs.copyFileSync(run.bundle, `${gradeDir}/${c.task.id}.bundle`);
    }
    keys[`${c.task.id}:${c.seed}`] = cellKey(r);
    const checks = (['first', 'final'] as const).map((which) => ({ lessonId, which, saved: c[which], regraded: c[which], flip: false, reason: null, checkerSha: ids[lessonId] }));
    repro.push({ schema: 'z0-regrade/1', pass: 'repro', key: cellKey(r), status: 'done', error: null, lessonId, staleLessonId: null, checks, acceptance: { saved: true, regraded: true, flip: false, reason: null }, extraEnvKeys: [] });
  });
  put(`${dir}/run/g5/regrade.jsonl`, repro.map((row) => `${JSON.stringify(row)}\n`).join(''));
  const pairs = u.round1.map(([cell, which, label], i) => {
    const c = u.cells.find((x) => `${x.task.id}:${x.seed}` === cell)!;
    return { file: `p0${i + 1}`, pairId: `${keys[cell]}:${which}`, key: keys[cell], which, lessonId: c.task.lessonId, arm: ARM, stratum: `${ARM}/${c[which]}`, verdict: c[which], droppedCommands: 0, label };
  });
  putJson(`${dir}/run/g5/sealed/reader-r1.key.json`, { round: 1, seed: 1, n: 5, checkers: [], eligible: pairs.length, ineligible: 0, unblindable: 0, unblindableByStratum: {}, pairs: pairs.map(({ label, ...p }) => p) });
  const disagreements = pairs.filter((p) => p.label !== p.verdict).length;
  putJson(`${dir}/run/g5/sealed/reader-r1.score.json`, { round: 1, n: pairs.length, disagreements, perStratum: {}, labels: Object.fromEntries(pairs.map((p) => [p.file, p.label])) });
  put(`${root}/${u.batch}/done/${u.name.includes('-e') ? u.name : u.key}`, `${u.name}\n`);
  return dir;
}

interface GitCell { readonly stub: string; readonly pre: string; readonly first: string; readonly final: string; readonly bundle: string }

/** The command repository's one checked cell: a stub, three commits and their bundle, as the run saved them. */
function gitCell(base: string, r: FixtureRepo, t: TaskDef, out: string): GitCell {
  const cache = `${out}/repo-cache/q12`;
  testGit(base, 'clone', '-q', r.repo, cache);
  const work = `${base}/q12-work`;
  fs.mkdirSync(work, { recursive: true });
  const stub = checkoutBase(cache, work, 'q12', t, ARM);
  const w = (...a: string[]): string => testGit(work, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a).trim();
  const commit = (name: string): string => {
    put(`${work}/lib.js`, `module.exports = '${name}';\n`);
    w('add', '-A');
    w('commit', '-qm', name);
    return w('rev-parse', 'HEAD');
  };
  const [pre, first, final] = [commit('pre'), commit('first'), commit('final')];
  for (const [k, s] of [['pre', pre], ['first', first], ['final', final], ['finalCheck', final]]) w('update-ref', `refs/z0/grade/${k}`, s);
  const bundle = `${base}/q12.bundle`;
  w('bundle', 'create', '-q', bundle, 'refs/z0/grade/pre', 'refs/z0/grade/first', 'refs/z0/grade/final', 'refs/z0/grade/finalCheck', `^${stub}`);
  return { stub, pre, first, final, bundle };
}

function resultsRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args: string[]): void => void testGit(dir, ...args);
  git('init', '-q', '-b', 'z0/r4-results');
  for (const [k, v] of [['user.name', 'z0 test'], ['user.email', 'z0@example.invalid'], ['core.hooksPath', '.no-hooks'], ['commit.gpgsign', 'false']]) git('config', k, v);
  put(`${dir}/.gitkeep`, '');
  git('add', '.gitkeep');
  git('commit', '-qm', 'init');
}

/** The checkout copy: the branch's scripts with the pins, predictions, labeller pins and launcher pointed at this root, committed and tagged. */
function checkout(co: string, root: string, brief: string): void {
  for (const d of ['scripts', 'src/eval']) fs.cpSync(`${REPO}/${d}`, `${co}/${d}`, { recursive: true });
  for (const d of ['dist', 'node_modules']) fs.symlinkSync(`${REPO}/${d}`, `${co}/${d}`, 'junction');
  const sample = `${co}/scripts/token-eval/reader-sample.mjs`;
  edit(sample, /^export const POOLED_FAIL_SHA = '[0-9a-f]+';$/m, `export const POOLED_FAIL_SHA = '${sha(`${root}/g5r2/pooled-fail-r1.json`)}';`);
  edit(sample, /^export const DROPS_SHA = '[0-9a-f]+';$/m, `export const DROPS_SHA = '${sha(`${root}/g5r2/drops.json`)}';`);
  const pins = `${co}/${LABEL}/label-pins.sh`;
  edit(pins, /^LABEL_VERSION=.*$/m, 'LABEL_VERSION=9.9.9');
  edit(pins, /^LABEL_BRIEF_SHA256=.*$/m, `LABEL_BRIEF_SHA256=${sha(brief)}`);
  putJson(`${co}/scripts/token-eval/g5r2/predictions.json`, {
    expectedRescore: 0,
    pairs: [{ folder: 'batch1/q12-w1', pair: 'p01', check: 'final', lessonId: COMMAND_LESSON, round1: { checker: 'fail', reader: 'pass' }, predicted: 'pass' }],
  });
  fs.copyFileSync(`${HERE}/s4-regrade.ps1`, `${co}/scripts/token-eval/r4-launch/s4-regrade.ps1`);
  put(`${co}/.gitignore`, 'dist\nnode_modules\n');
  const git = (...a: string[]): string => testGit(co, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a).trim();
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'fixture checkout');
  git('tag', TAG);
}

/** Builds the checkout and the root under a new temp folder. */
export function makeE2e(): E2e {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'g5r2-e2e-'))).replace(/\\/g, '/');
  const [co, root] = [`${base}/co`, `${base}/root`];
  SETUP_MARK = `${base}/setup-failed-once`;
  const r = makeRepo();
  const q12 = sequenceOf(r, 'q12', [{ id: COMMAND_LESSON, rule: 'Run the CoreTests with dotnet test and its --project and --framework net8.0 options.', script: 'checks/r3-q12-1/q12-f1-l2.mjs' }], 'q12-t3');
  const dk = sequenceOf(r, 'dk', [
    { id: 'dk-f1-l1', rule: 'Keep each change in the library file.', script: 'checks/r3-dk-1/diff.mjs' },
    { id: DROPPED, rule: 'Add a line for each fix.', script: 'checks/r3-dk-1/diff.mjs' },
  ], null);
  const lk = sequenceOf(r, 'lk', [{ id: 'lk-f1-l1', rule: 'Keep each change small.', script: 'checks/r3-lk-1/diff.mjs' }], null);
  const freeze8 = `${base}/freeze8`;
  freeze8With(freeze8, { q12: q12.spec, dk: dk.spec, lk: lk.spec });
  applyCheckers(freeze8, `${root}/tasks`);
  const ids: Record<string, string> = { [COMMAND_LESSON]: 'freeze-8' };
  for (const [key, l] of [['dk', 'dk-f1-l1'], ['dk', DROPPED], ['lk', 'lk-f1-l1']]) ids[l] = checkerIdentity({ checkPath: `${root}/tasks/${key}/checks/r3-${key}-1/diff.mjs`, check: { script: 'x', args: [] } });

  const pass = (task: TaskDef, seed = 1): Cell => ({ task, seed, first: 'pass', final: 'pass' });
  const [qt, dt, lt] = [q12.tasks, dk.tasks, lk.tasks];
  const lkSeed2 = lt.map((t) => pass(t, 2));
  const units: Unit[] = [
    { batch: 'batch1', key: 'q12', name: 'q12-w1', cells: [pass(qt[0]), { task: qt[1], seed: 1, first: 'pass', final: 'fail', ran: true }, pass(qt[2])], round1: [['q12-t3:1', 'final', 'pass'], ['q12-t0:1', 'first', 'pass']] },
    { batch: 'batch1', key: 'dk', name: 'dk-w1', cells: dt.map((t) => pass(t)), round1: [['dk-t3:1', 'first', 'pass'], ['dk-t4:1', 'first', 'pass']] },
    { batch: 'batch2', key: 'lk', name: 'lk-w1', cells: [...lt.map((t) => pass(t)), ...lkSeed2.map((c, i) => (i === 1 ? { ...c, leak: true } : c))], round1: [['lk-t3:1', 'first', 'pass']] },
    { batch: 'batch2', key: 'lk', name: 'lk-e2', cells: lkSeed2, round1: [['lk-t3:2', 'first', 'pass']] },
  ];
  const git = gitCell(base, r, qt[1], `${root}/batch1/q12-w1/run`);
  const folders = units.map((u) => unitFolder(root, u, ids, u.key === 'q12' ? git : null));
  const lkFirst = `${root}/batch2/lk-w1`;
  const merged = merge(['--first', `${lkFirst}/run`, '--leaks', `${lkFirst}/leaks.json`, '--first-off-pin', `${lkFirst}/off-pin.json`, '--rerun-of', `${root}/batch2/lk-e2/run`, '--out', `${root}/merged/batch2/lk-w1`]);
  if (merged.code !== 0) throw new Error(`z0-merge round 1: ${merged.stderr}`);

  putJson(`${root}/g5r2/pooled-fail-r1.json`, { readerSample: { n: 6, disagreements: 1 }, g5: { folders: folders.map((f) => ({ file: `${f}/run/grading.json`, g5: { readerRound: 1 } })) } });
  putJson(`${root}/g5r2/drops.json`, { lessons: [DROPPED], tasks: dt.filter((t) => t.lessonId === DROPPED).map((t) => t.id), supersedes: {} });
  putJson(`${root}/g5r2/sealed/pretag-counts.json`, { bearsSha256: sha(`${REPO}/scripts/token-eval/g5r2/checker/bears.mjs`) });
  put(`${root}/DRYRUN`, '');
  putJson(`${root}/repos.json`, { q12: { toolchain: 'node' }, dk: { toolchain: 'node' }, lk: { toolchain: 'node' } });
  putJson(`${root}/pins-r4.json`, { batch1Keys: 'q12,dk', batch2Keys: 'lk', effort: 'medium' });
  putJson(`${root}/prices.json`, PRICES4);
  for (const source of ['pre-freeze', 'batch-1']) putJson(`${root}/levels/${source}.json`, levelsFile(source, 0.999));
  putJson(`${root}/seed-rule.json`, seedRule(3));
  putJson(`${root}/blind-key.json`, { codes: { [ARM]: 'K1' } });
  const d = drift();
  put(`${root}/r3drift/dr.jsonl`, `${jsonl(d.records)}\n`);
  put(`${root}/r3drift/dp.json`, JSON.stringify(d.plan));
  put(`${root}/drift-inputs.txt`, `--runs ${root}/r3drift/dr.jsonl --plan ${root}/r3drift/dp.json\n`);
  put(`${root}/raise/NONE`, 'sha\n');
  putJson(`${root}/raise/max-seed.json`, { maxSeed: 3, count: 3 });
  resultsRepo(`${root}/results`);

  const brief = `${base}/brief.md`;
  put(brief, 'Label each pair pass, fail or na.\n');
  checkout(co, root, brief);
  const stubs = `${base}/stubs`;
  fs.mkdirSync(stubs, { recursive: true });
  fs.copyFileSync(`${HERE}/z0-pins-check.mjs`, `${stubs}/z0-pins-check.mjs`);
  return { base, co, root, brief, fake: `${HERE}/fake-claude.mjs`, stubs, setupMark: SETUP_MARK };
}
