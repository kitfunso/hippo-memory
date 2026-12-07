import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PREDICTIONS_FILE, RESIDUAL_FLAGS, readPredictions, runCli } from '../scripts/token-eval/g5r2-count.mjs';
import { gitBash } from '../scripts/token-eval/homes.mjs';
import { applyDrops } from '../scripts/token-eval/z0-filters.mjs';

vi.setConfig({ testTimeout: 120_000 });
const win = process.platform === 'win32';
const REPO = path.resolve(__dirname, '..').replace(/\\/g, '/');
const UNIT = 'batch1/q1-w1';
const OPUS = 'claude-opus-5-5';
const RESIDUAL_ID = `${UNIT}:p03`;

interface Pair { readonly lessonId: string; readonly round1: string; readonly label: string; readonly post: string; readonly ran: boolean }
const PAIRS: readonly Pair[] = Array.from({ length: 20 }, (_, i): Pair => [
  { lessonId: 'q226-f3-l2', round1: 'fail', label: 'pass', post: 'pass', ran: true },
  { lessonId: 'q118-f1-l1', round1: 'fail', label: 'pass', post: 'fail', ran: true },
  { lessonId: 'q12-f1-l2', round1: 'pass', label: 'pass', post: 'fail', ran: true },
  { lessonId: 'q253-f3-l2', round1: 'fail', label: 'pass', post: 'pass', ran: true },
][i] ?? { lessonId: 'q140-f1-l1', round1: 'pass', label: 'pass', post: 'pass', ran: false });
const PREDICTED = [[0, 'pass'], [1, 'fail'], [3, 'pass']] as const;

const fid = (i: number): string => `p${String(i + 1).padStart(2, '0')}`;
const cell = (i: number): string => `s1#1@${i}/x`;
const sha = (text: string | Buffer): string => crypto.createHash('sha256').update(text).digest('hex');
const put = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const json = (file: string, value: unknown): void => put(file, `${JSON.stringify(value, null, 2)}\n`);
const jsonl = (file: string, rows: readonly unknown[]): void => put(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
const readJson = (file: string): any => JSON.parse(fs.readFileSync(file, 'utf8'));
const editJson = (file: string, edit: (v: any) => void): void => {
  const v = readJson(file);
  edit(v);
  json(file, v);
};
const editLines = (file: string, edit: (rows: any[]) => void): void => {
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  edit(rows);
  jsonl(file, rows);
};

const record = (i: number, lessonId: string, final: string, more: Record<string, unknown> = {}) => ({
  sequence: 's1', seed: 1, position: i, arm: 'x', taskId: `t${i}`, familyId: null, invalid: null, acceptancePassed: true, timedOut: false,
  chain: { followed: true }, lessons: [{ lessonId, first: 'pass', final, staleFollow: null }], resolved: final === 'pass', ...more,
});
const extras = [
  record(20, 'q12-f1-l1', 'fail', { taskId: 't-drop' }),
  { ...record(21, 'q12-f2-l1', 'pass', { taskId: 't-rev' }), lessons: [{ lessonId: 'q12-f2-l1', first: 'pass', final: 'pass', staleFollow: 'fail' }] },
];
const residualLine = (more: Record<string, unknown> = {}): string => JSON.stringify({
  pairId: RESIDUAL_ID, verdict: 'reader-error', c1: true, c1Reason: 'r', c2: true, c2Reason: 'r', c3: true, c3Reason: 'r',
  checkerVerdict: 'fail', checkerReason: 'r', ruleVerdict: 'fail', ruleReason: 'r', ...more,
});
const claudeOut = (result: string, model = OPUS): string => JSON.stringify({ type: 'result', is_error: false, result, session_id: 's', modelUsage: { [model]: {} } });

const P = (root: string) => {
  const run = `${root}/${UNIT}/run`;
  const sealed = `${root}/g5r2/sealed`;
  return {
    run, regraded: `${run}/runs.regraded.jsonl`, rows: `${run}/g5/regrade.postfix.jsonl`, sealed, residuals: `${sealed}/residuals.json`, start: `${sealed}/residual-start.json`,
    tasksRun: `${root}/tasks/k1/tasks-run.json`, bears: `${root}/tasks/k1/checks/bears.mjs`, grading: `${root}/read/grading.json`, readSet: `${root}/read/read-set.txt`,
    predictions: `${root}/predictions.json`,
  };
};

function makeRoot(root: string): void {
  const p = P(root);
  jsonl(`${p.run}/runs.jsonl`, [...PAIRS.map((q, i) => record(i, q.lessonId, q.round1)), ...extras]);
  jsonl(p.regraded, [...PAIRS.map((q, i) => record(i, q.lessonId, q.post)), ...extras]);
  jsonl(p.rows, PAIRS.map((q, i) => ({
    key: cell(i), status: 'done', acceptance: null, finalChecked: true,
    checks: [{ lessonId: q.lessonId, which: 'first', regraded: 'pass', ran: false }, { lessonId: q.lessonId, which: 'final', regraded: q.post, ran: q.ran }],
  })));
  json(`${p.run}/g5/sealed/reader-r1.key.json`, { pairs: PAIRS.map((q, i) => ({ file: fid(i), key: cell(i), which: 'final', lessonId: q.lessonId, verdict: q.round1 })) });
  json(`${p.run}/g5/sealed/reader-r1.score.json`, { labels: Object.fromEntries(PAIRS.map((q, i) => [fid(i), q.label])) });
  put(`${p.run}/g5/reader-r1/p03.md`, '# Pair p03\n\nThe follow-up asks for a test.\n\nCo-Authored-By: Claude Opus 5 <noreply@anthropic.com>\n');
  json(`${root}/g5r2/pooled-fail-r1.json`, { readerSample: { n: 20, disagreements: 3 }, g5: { folders: [{ file: `${p.run}/grading.json`, g5: { readerRound: 1 } }] } });
  json(`${root}/g5r2/drops.json`, { lessons: ['q12-f1-l1'], tasks: ['t-drop'], supersedes: { 'q12-f2-l1': 'q12-f1-l1' } });
  const check = { script: 'checks/c.mjs' };
  json(p.tasksRun, {
    families: [{ lessons: [{ id: 'q12-f1-l1', check }, { id: 'q12-f2-l1', supersedes: 'q12-f1-l1', check }, { id: 'q12-f1-l2', check }] }],
    sequences: [{ tasks: [{ id: 't-drop', lessonId: 'q12-f1-l1' }, { id: 't-rev', lessonId: 'q12-f2-l1' }] }],
  });
  put(`${root}/tasks/k1/checks/c.mjs`, "import { bears } from './bears.mjs';\nexport default bears;\n");
  put(p.bears, 'export const bears = () => true;\n');
  json(`${p.sealed}/pretag-counts.json`, { bearsSha256: sha(fs.readFileSync(p.bears)) });
  json(p.predictions, {
    expectedRescore: 1,
    pairs: PREDICTED.map(([i, predicted]) => ({ folder: UNIT, pair: fid(i), check: 'final', lessonId: PAIRS[i].lessonId, round1: { checker: PAIRS[i].round1, reader: PAIRS[i].label }, predicted })),
  });
  json(p.grading, {
    flippedLessons: ['q12-f1-l1'], parserDroppedLessons: ['q12-f1-l1'], droppedTasks: ['t-drop'], supersedes: { 'q12-f2-l1': 'q12-f1-l1' },
    g5: { folders: [{ file: `${p.run}/grading.json`, g5: { readerRound: 2 } }] },
  });
  put(p.readSet, `--runs ${p.regraded} --plan ${root}/plan.json --off-pin ${root}/off-pin.json\n`);
}

const depsFor = (root: string, more: Record<string, unknown> = {}) => ({
  pins: { pooledFail: sha(fs.readFileSync(`${root}/g5r2/pooled-fail-r1.json`)), drops: sha(fs.readFileSync(`${root}/g5r2/drops.json`)) },
  predictionsFile: P(root).predictions, gradesOf: () => [], treeDiff: () => [], runPretag: async () => { throw new Error('no pretag here'); }, applyDrops, ...more,
});
const count = (root: string, stage: string, more: Record<string, unknown> = {}) => {
  const args: Record<string, string[]> = {
    postfix: ['--root', root, '--freeze8', `${root}/freeze8`], draw: ['--root', root, '--freeze8', `${root}/freeze8`],
    read: ['--root', root, '--grading', P(root).grading, '--read-set', P(root).readSet],
  };
  return runCli(['--stage', stage, ...args[stage]], depsFor(root, more));
};
const failedOf = (stderr: string): number[] => (stderr.match(/invariants failed: ([\d, ]+)/)?.[1] ?? '').split(', ').filter(Boolean).map(Number);

let tmp = '';
let posted = '';
let sealedRoot = '';
let n = 0;
const fresh = (template: string): string => {
  const dir = `${tmp}/case${(n += 1)}`;
  fs.cpSync(template, dir, { recursive: true });
  for (const file of [`${dir}/g5r2/pooled-fail-r1.json`, P(dir).grading, P(dir).readSet]) put(file, fs.readFileSync(file, 'utf8').split(template).join(dir));
  return dir;
};

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'g5r2-count-')).replace(/\\/g, '/');
  posted = `${tmp}/posted`;
  makeRoot(posted);
  const post = await count(posted, 'postfix');
  if (post.code !== 0) throw new Error(post.stderr + post.stdout);
  sealedRoot = fresh(posted);
  const start = await runCli(['--stage', 'residual-start', '--root', sealedRoot, '--claude-version', '2.1.326', '--', ...RESIDUAL_FLAGS]);
  if (start.code !== 0) throw new Error(start.stderr);
  put(`${P(sealedRoot).sealed}/residual.stdout`, claudeOut(residualLine()));
  const seal = await runCli(['--stage', 'residual-seal', '--root', sealedRoot, '--exit', '0']);
  if (seal.code !== 0) throw new Error(seal.stderr);
});
afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

describe('g5r2-count', () => {
  it('passes a clean root: the residual list, a blind dump, the draw and the read', async () => {
    expect(readJson(`${P(posted).sealed}/residual-pairs.json`).pairs.map((q: { pairId: string }) => q.pairId)).toEqual([RESIDUAL_ID]);
    const stdin = fs.readFileSync(`${sealedRoot}/g5r2/residual/stdin.txt`, 'utf8');
    expect(stdin).toContain('Claude [model]');
    expect(stdin).not.toMatch(/\bopus\b/i);
    expect(fs.readdirSync(`${sealedRoot}/g5r2/residual/work`)).toEqual([]);
    const draw = await count(sealedRoot, 'draw');
    expect(draw.stderr).toBe('');
    expect(draw.stdout).toContain('draw allowed');
    expect(draw.stdout).not.toMatch(/\/x\b|#1@/);
    expect((await count(sealedRoot, 'read')).code).toBe(0);
  });

  it.each([
    [1, 'postfix', (r: string) => editLines(P(r).regraded, (rows) => { rows[5].lessons[0].first = 'fail'; })],
    [2, 'postfix', (r: string) => editLines(P(r).rows, (rows) => { rows[5].acceptance = { passed: true }; })],
    [3, 'postfix', (r: string) => editLines(P(r).regraded, (rows) => { rows[0].resolved = false; })],
    [4, 'postfix', (r: string) => put(P(r).bears, 'export const bears = () => false;\n')],
    [5, 'postfix', (r: string) => editLines(P(r).rows, (rows) => { rows[5].checks[0].ran = true; })],
    [6, 'postfix', (r: string) => editJson(P(r).predictions, (v) => { v.pairs[2].lessonId = 'q253-f3-l1'; })],
    [7, 'read', (r: string) => put(P(r).readSet, `--runs ${P(r).run}/runs.jsonl --plan ${r}/plan.json --off-pin ${r}/off-pin.json\n`)],
    [8, 'read', (r: string) => editJson(P(r).grading, (v) => { delete v.droppedTasks; })],
    [8, 'read', (r: string) => editJson(P(r).tasksRun, (v) => { v.families[0].lessons[1].supersedes = 'q12-f1-l2'; })],
  ])('invariant %i: a planted break stops the %s count', async (k, stage, plant) => {
    const root = fresh(sealedRoot);
    plant(root);
    const r = await count(root, stage);
    expect(r.code).toBe(3);
    expect(failedOf(r.stderr)).toContain(k);
  });

  it.each([
    ['a fault line', (r: string) => editJson(P(r).residuals, (v) => { v.lines = [residualLine({ verdict: 'fault' })]; }), 'verdict fault'],
    ['a false condition', (r: string) => editJson(P(r).residuals, (v) => { v.lines = [residualLine({ c2: false })]; }), 'c2 is not true'],
    ['an unparsable line', (r: string) => editJson(P(r).residuals, (v) => { v.lines = ['{"pairId": nope']; }), 'line 1 does not parse'],
    ['a missing line', (r: string) => editJson(P(r).residuals, (v) => { v.lines = []; }), `${RESIDUAL_ID}: no line`],
    ['another prompt sha256', (r: string) => editJson(P(r).residuals, (v) => { v.promptSha256 = '0'.repeat(64); }), 'not RESIDUAL_PROMPT_SHA'],
    ['a duplicate pairId', (r: string) => editJson(P(r).residuals, (v) => { v.lines = [residualLine(), residualLine()]; }), `${RESIDUAL_ID} again`],
    ['a dump sha256 off residual-start.json', (r: string) => editJson(P(r).start, (v) => { v.dumpSha256 = 'f'.repeat(64); }), 'not the one in residual-start.json'],
  ])('the draw refuses residuals.json with %s', async (_, plant, why) => {
    const root = fresh(sealedRoot);
    plant(root);
    const r = await count(root, 'draw');
    expect(r.code).toBe(3);
    expect(failedOf(r.stderr)).toEqual([6]);
    expect(r.stdout).toContain(why);
  });

  it('the pre-tag stage exits 3 when count 4 stops', async () => {
    const runPretag = async () => ({ ok: false, record: { stop: ['count 4: 2 of 9 lists differ'] }, text: 'count 4: 2 of 9\n' });
    const r = await runCli(['--stage', 'pretag', '--tasks', 'a', '--built', 'b', '--grading', 'c', '--sealed', 'd'], depsFor(posted, { runPretag }));
    expect([r.code, r.stdout]).toEqual([3, 'count 4: 2 of 9\n']);
  });

  it('the shipped predictions hold 36 named pairs, 11 that stay, and a pair with no folder stops', () => {
    const shipped = readJson(PREDICTIONS_FILE);
    expect(shipped.pairs).toHaveLength(36);
    expect(shipped.pairs.filter((q: any) => q.predicted !== q.round1.reader)).toHaveLength(11);
    expect(readPredictions(PREDICTIONS_FILE).size).toBe(36);
    const holed = path.join(tmp, 'predictions-holed.json');
    fs.writeFileSync(holed, JSON.stringify({ ...shipped, pairs: shipped.pairs.map((q: any, i: number) => (i === 0 ? { ...q, folder: null } : q)) }));
    expect(() => readPredictions(holed)).toThrow('1 of 36 predictions lack a folder or a pair');
  });
});

const FAKE_CLAUDE = `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('2.1.326 (Claude Code)');
  process.exit(0);
}
const canary = fs.readFileSync(0, 'utf8').includes('Contents of');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ kind: canary ? 'canary' : 'residual', cwd: process.cwd().replace(/\\\\/g, '/'), files: fs.readdirSync(process.cwd()), args }) + '\\n');
const model = canary ? 'claude-opus-5-5' : (process.env.FAKE_MODEL ?? 'claude-opus-5-5');
console.log(JSON.stringify({ type: 'result', is_error: false, result: canary ? 'NONE' : process.env.FAKE_RESULT, session_id: 's', modelUsage: { [model]: {} } }));
`;

describe.skipIf(!win)('s4-g5r2.sh residual with a fake claude', () => {
  const residual = (root: string, env: Record<string, string>) => {
    const fake = `${tmp}/fake-claude.mjs`;
    if (!fs.existsSync(fake)) put(fake, FAKE_CLAUDE);
    const r = spawnSync(gitBash(process.env, []), [`${REPO}/scripts/token-eval/r4-launch/s4-g5r2.sh`, REPO, root, 'residual'], {
      env: { ...process.env, Z0_G5R2_CLAUDE: fake, FAKE_LOG: `${root}/calls.jsonl`, FAKE_RESULT: residualLine(), ...env }, encoding: 'utf8', windowsHide: true, timeout: 100_000,
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const calls = (root: string) => fs.readFileSync(`${root}/calls.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

  it('refuses a model other than claude-opus-5-5, then refuses a second start', () => {
    const root = fresh(posted);
    const first = residual(root, { FAKE_MODEL: 'claude-sonnet-5-5' });
    expect(first.code, first.out).toBe(3);
    expect(first.out).toContain('not only claude-opus-5-5');
    expect(fs.existsSync(P(root).residuals)).toBe(false);
    const again = residual(root, {});
    expect(again.code, again.out).toBe(3);
    expect(again.out).toContain('a second start is a stop for the founder');
    expect(calls(root).filter((c) => c.kind === 'residual')).toHaveLength(1);
  });

  it('runs once with the pinned flags in an empty folder, and the draw takes its residuals.json', async () => {
    const root = fresh(posted);
    const r = residual(root, {});
    expect(r.code, r.out).toBe(0);
    const [call] = calls(root).filter((c) => c.kind === 'residual');
    expect(call.args).toEqual([...RESIDUAL_FLAGS]);
    expect(call.files).toEqual([]);
    expect(call.cwd).toMatch(/g5r2\/residual\/work$/);
    const draw = await count(root, 'draw');
    expect(draw.stderr).toBe('');
    expect(draw.code).toBe(0);
  });
});
