import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { pinnedDrops } from '../scripts/token-eval/reader-sample.mjs';
import * as analyze from '../scripts/token-eval/z0-analyze.mjs';
import { applyDrops } from '../scripts/token-eval/z0-filters.mjs';
import { runCli as combine } from '../scripts/token-eval/z0-grading-combine.mjs';
import { runCli as leaks } from '../scripts/token-eval/z0-leaks.mjs';
import { runCli as merge } from '../scripts/token-eval/z0-merge.mjs';
import { rebind } from '../scripts/token-eval/z0-rebind.mjs';
import { runCli as readSet } from '../scripts/token-eval/z0-read-set.mjs';
import { cellKey, resolvedOf } from '../scripts/token-eval/z0-records.mjs';
import { DESIGNS } from '../scripts/token-eval/arms.mjs';
import { cleanup, tmp } from './fixtures/z0-harness.js';
import { GRADING, generate, jsonl, planOf, type Z0Record } from './fixtures/z0-gen.js';
import { R4, R4_ARGV, SPEND, STAT, cleanUp, corpus, loose, parse, readInputs, workspace } from './fixtures/z0-r4-read.js';

vi.setConfig({ testTimeout: 60_000 });
afterEach(cleanup);
afterAll(cleanUp);

const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const put = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const json = (file: string, value: unknown) => put(file, `${JSON.stringify(value)}\n`);
const forward = (p: string) => p.replace(/\\/g, '/');

const finalFailed = (r: Z0Record): Z0Record => {
  const next = { ...r, lessons: r.lessons.map((l, i) => (i === 0 ? { ...l, final: 'fail' } : l)) } as Z0Record;
  return { ...next, resolved: resolvedOf(next) };
};

const DROPS = { lessons: ['q12-f1-l1'], tasks: ['q12-f1-teach', 'q12-f1-a1'], supersedes: { 'q12-f1-l2': 'q12-f1-l1' } };

describe('z0-grading-combine --round 2 --drops', () => {
  function part(root: string, name: string, g5: Record<string, unknown>) {
    const dir = path.join(root, name);
    const pairs = [{ file: `${name}-a`, which: 'first', verdict: 'pass' }, { file: `${name}-b`, which: 'final', verdict: 'fail' }];
    const round = (g5.readerRound as number) ?? 1;
    json(path.join(dir, 'g5', 'sealed', `reader-r${round}.key.json`), { pairs });
    json(path.join(dir, 'g5', 'sealed', `reader-r${round}.score.json`), { labels: { [`${name}-a`]: 'pass', [`${name}-b`]: 'fail' } });
    json(path.join(dir, 'grading.json'), { g5, readerSample: { n: 2, disagreements: 0 }, flippedLessons: ['L9'], acceptanceFlips: 0 });
    return path.join(dir, 'grading.json');
  }
  function scene() {
    const root = tmp('z0-g5r2-combine-');
    const drops = path.join(root, 'drops.json');
    json(drops, DROPS);
    const pin = (f: string) => pinnedDrops(f, sha(drops));
    const [a, b] = [part(root, 'a', { readerRound: 2, pass: 'postfix' }), part(root, 'b', { readerRound: 2, pass: 'postfix' })];
    return { root, drops, pin, a, b, out: path.join(root, 'grading.json') };
  }

  it('writes the dropped lessons, tasks and supersedes, and adds the lessons to flippedLessons', () => {
    const s = scene();
    const done = combine(['--grading', s.a, '--grading', s.b, '--round', '2', '--drops', s.drops, '--out', s.out], s.root, s.pin);
    expect(done).toMatchObject({ code: 0, stdout: expect.stringContaining('1 dropped lessons, 2 dropped tasks') });
    expect(JSON.parse(fs.readFileSync(s.out, 'utf8'))).toMatchObject({
      parserDroppedLessons: ['q12-f1-l1'], droppedTasks: ['q12-f1-a1', 'q12-f1-teach'], supersedes: DROPS.supersedes, flippedLessons: ['L9', 'q12-f1-l1'],
    });
  });

  it('stops on a part without round 2, a part without the post-fix pass, --round with no --drops and --drops with no --round', () => {
    const s = scene();
    const one = part(s.root, 'one', { readerRound: 1, pass: 'postfix' });
    const repro = part(s.root, 'repro', { readerRound: 2, pass: 'repro' });
    const call = (...extra: string[]) => combine(['--out', s.out, ...extra], s.root, s.pin);
    expect(call('--grading', s.a, '--grading', one, '--round', '2', '--drops', s.drops)).toMatchObject({ code: 1, stderr: expect.stringContaining(`${one}: reader round 1, not 2`) });
    expect(call('--grading', s.a, '--grading', repro, '--round', '2', '--drops', s.drops)).toMatchObject({ code: 1, stderr: expect.stringContaining(`${repro}: no post-fix pass`) });
    expect(call('--grading', s.a, '--round', '2')).toMatchObject({ code: 1, stderr: expect.stringContaining('needs --drops') });
    expect(call('--grading', s.a, '--drops', s.drops)).toMatchObject({ code: 1, stderr: expect.stringContaining('--drops needs --round 2') });
    expect(fs.existsSync(s.out)).toBe(false);
  });
});

describe('applyDrops() with droppedTasks and supersedes', () => {
  const g = generate({ design: DESIGNS.r4, repos: 1 });
  const records = parse(g.records);
  const reversal = records.find((r: any) => r.lessons[0]?.staleFollow !== null && r.lessons.length > 0)!;
  const lessonId = reversal.lessons[0].lessonId;
  const task = records.find((r: any) => r.lessons.length > 0 && r.taskId !== reversal.taskId)!.taskId;

  it('removes the dropped task from every arm and seed and keeps the other tasks', () => {
    const held = records.filter((r: any) => r.taskId === task);
    expect(new Set(held.map((r: any) => r.arm)).size).toBeGreaterThan(1);
    const kept = applyDrops(records, { droppedTasks: [task] }, null);
    expect(kept.filter((r: any) => r.taskId === task)).toHaveLength(0);
    expect(kept).toHaveLength(records.length - held.length);
  });

  it('clears the stale verdict of a reversal whose replaced lesson is dropped or flipped, and no other', () => {
    const at = (grading: any) => applyDrops(records, grading, null).find((r: any) => r.taskId === reversal.taskId && r.arm === reversal.arm && r.seed === reversal.seed)!;
    expect(reversal.lessons[0].staleFollow).not.toBeNull();
    expect(at({ flippedLessons: ['old-lesson'], supersedes: { [lessonId]: 'old-lesson' } }).lessons[0]).toMatchObject({ lessonId, staleFollow: null });
    expect(at({ flippedLessons: ['other'], supersedes: { [lessonId]: 'old-lesson' } }).lessons[0].staleFollow).toBe(reversal.lessons[0].staleFollow);
    expect(at({ flippedLessons: ['old-lesson'], supersedes: {} }).lessons[0].staleFollow).toBe(reversal.lessons[0].staleFollow);
  });
});

describe('z0-read-set --regraded', () => {
  const REGRADED = 'runs.regraded.jsonl';
  function scene() {
    const root = tmp('z0-g5r2-readset-');
    const R = forward(root);
    json(path.join(root, 'pins-r4.json'), { batch1Keys: 'k1', batch2Keys: 'k2' });
    const folder = (b: string, name: string) => {
      put(path.join(root, b, name, 'run', REGRADED), 'x\n');
      put(path.join(root, b, name, 'run', 'plan.json'), '[]');
      put(path.join(root, b, name, 'off-pin.regraded.json'), '{}');
      return name;
    };
    const mark = (b: string, key: string, name: string) => put(path.join(root, b, 'done', key), `${name}\n`);
    json(path.join(root, 'batch1', folder('batch1', 'k1-w1'), 'leaks.json'), { leaks: [] });
    mark('batch1', 'k1', 'k1-w1');
    json(path.join(root, 'batch2', folder('batch2', 'k2-w1'), 'leaks.json'), { leaks: [{ sequence: 's', seed: 2 }] });
    mark('batch2', 'k2', 'k2-w1');
    folder('batch2', 'k2-e2');
    mark('batch2', 'k2-e2', 'k2-e2');
    const merged = path.join(root, 'merged', 'batch2', 'k2-w1');
    put(path.join(merged, REGRADED), 'y\n');
    put(path.join(merged, 'plan.json'), '[]');
    put(path.join(merged, 'off-pin.regraded.json'), '{}');
    const manifest = (file: string, hash: string) => json(path.join(merged, 'merge.json'), { schema: 'z0-merge/1', first: { dir: merged, file, sha256: hash }, firstRun: { plannedSequenceSeeds: 3, leakedSequenceSeeds: 1 } });
    manifest(REGRADED, sha(path.join(merged, REGRADED)));
    put(path.join(root, 'raise', 'NONE'), 'sha\n');
    const out = path.join(root, 'read-set.txt');
    const call = (...extra: string[]) => readSet(['--root', root, '--batches', '1,2', ...extra, '--out', out]);
    return { root, R, merged, manifest, out, call };
  }

  it('names the regraded run, off-pin and merge files of every line, in a folder, a merge and a rerun', () => {
    const s = scene();
    expect(s.call('--regraded')).toMatchObject({ code: 0, stdout: 'read set: 3 lines; regraded in 3 of 3 (2 folders, 1 merges)\n' });
    expect(fs.readFileSync(s.out, 'utf8').split('\n')).toEqual([
      `--runs ${s.R}/batch1/k1-w1/run/${REGRADED} --plan ${s.R}/batch1/k1-w1/run/plan.json --off-pin ${s.R}/batch1/k1-w1/off-pin.regraded.json`,
      `--runs ${s.R}/merged/batch2/k2-w1/${REGRADED} --plan ${s.R}/merged/batch2/k2-w1/plan.json --off-pin ${s.R}/merged/batch2/k2-w1/off-pin.regraded.json --merge-manifest ${s.R}/merged/batch2/k2-w1/merge.json`,
      `--runs ${s.R}/batch2/k2-e2/run/${REGRADED} --plan ${s.R}/batch2/k2-e2/run/plan.json --off-pin ${s.R}/batch2/k2-e2/off-pin.regraded.json`,
      '',
    ]);
  });

  it('stops when a line lacks its regraded file, when a merge names the raw first run or a changed one, and keeps the old stop without the flag', () => {
    const s = scene();
    fs.rmSync(path.join(s.root, 'batch2', 'k2-e2', 'run', REGRADED));
    expect(s.call('--regraded')).toMatchObject({ code: 3, stderr: expect.stringContaining(`k2-e2/run/${REGRADED} is missing`) });
    put(path.join(s.root, 'batch2', 'k2-e2', 'run', REGRADED), 'x\n');
    s.manifest('runs.jsonl', 'z');
    expect(s.call('--regraded')).toMatchObject({ code: 3, stderr: expect.stringContaining('names runs.jsonl as its first run') });
    s.manifest(REGRADED, 'stale');
    expect(s.call('--regraded')).toMatchObject({ code: 3, stderr: expect.stringContaining('missing or changed since the merge') });
    expect(s.call()).toMatchObject({ code: 3, stderr: expect.stringContaining('never take a regraded runs file') });
  });
});

describe('z0-rebind and z0-merge --regraded', () => {
  const g = generate({ design: DESIGNS.r4, repos: 1 });
  const hit = g.records.findIndex((r) => r.lessons.length > 0 && r.seed === 1);
  const regradedOf = (records: Z0Record[]) => records.map((r, i) => (i === hit ? finalFailed(r) : r));

  function folder(root: string, records: Z0Record[], regraded: Z0Record[] | null) {
    const dir = path.join(root, 'k1-w1');
    put(path.join(dir, 'run', 'runs.jsonl'), `${jsonl(records)}\n`);
    if (regraded !== null) put(path.join(dir, 'run', 'runs.regraded.jsonl'), `${jsonl(regraded)}\n`);
    json(path.join(dir, 'run', 'plan.json'), planOf(records));
    json(path.join(dir, 'off-pin.json'), { schema: 'z0-offpin/1', runs: [{ dir: path.join(dir, 'run'), file: 'runs.jsonl', sha256: sha(path.join(dir, 'run', 'runs.jsonl')) }], voids: [] });
    return dir;
  }

  it('binds the off-pin file to the regraded runs file and keeps the raw one', () => {
    const dir = folder(tmp('z0-g5r2-rebind-'), g.records, regradedOf(g.records));
    const before = sha(path.join(dir, 'off-pin.json'));
    expect(rebind(dir)).toMatchObject({ lines: g.records.length, voids: 0 });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'off-pin.regraded.json'), 'utf8')).runs).toEqual([{ dir: path.join(dir, 'run'), file: 'runs.regraded.jsonl', sha256: sha(path.join(dir, 'run', 'runs.regraded.jsonl')) }]);
    expect(sha(path.join(dir, 'off-pin.json'))).toBe(before);
  });

  it('stops on a line that differs outside lessons[0].final and resolved, on a line with no lesson that differs, and on a resolved that is not resolvedOf()', () => {
    const bare = g.records.findIndex((r) => r.lessons.length === 0);
    const run = (mend: (rs: Z0Record[]) => void) => {
      const regraded = regradedOf(g.records).map((r) => ({ ...r }));
      mend(regraded);
      return () => rebind(folder(tmp('z0-g5r2-rebind-bad-'), g.records, regraded));
    };
    expect(run((rs) => { rs[hit] = { ...rs[hit]!, costUsd: 99 } as Z0Record; })).toThrow(/line \d+ differs from runs.jsonl outside lessons\[0\].final and resolved/);
    expect(run((rs) => { rs[bare] = { ...rs[bare]!, resolved: !rs[bare]!.resolved }; })).toThrow(/line \d+ differs/);
    expect(run((rs) => { rs[hit] = { ...rs[hit]!, resolved: !rs[hit]!.resolved }; })).toThrow(/resolved is not resolvedOf\(\)/);
    expect(run((rs) => { rs.pop(); })).toThrow(/lines, runs.jsonl has/);
  });

  it('merges the regraded first run beside the raw files, which stay as they were', () => {
    const root = tmp('z0-g5r2-merge-');
    const records = g.records.map((r) => (r.seed === 2 && r.position === 4 ? { ...r, leak: true } : r));
    const first = folder(root, records, null);
    const rerunRecords = records.filter((r) => r.seed === 2).map((r) => ({ ...r, leak: false, sessionId: `rerun-${r.position}` }));
    put(path.join(root, 'rerun', 'runs.jsonl'), `${jsonl(rerunRecords)}\n`);
    json(path.join(root, 'rerun', 'plan.json'), planOf(rerunRecords));
    const listed = path.join(root, 'leaks.json');
    expect(leaks(['--runs', path.join(first, 'run', 'runs.jsonl'), '--plan', path.join(first, 'run', 'plan.json'), '--out', listed, '--design', 'r4'])).toMatchObject({ code: 0 });
    const argv = ['--first', path.join(first, 'run'), '--leaks', listed, '--first-off-pin', path.join(first, 'off-pin.json'), '--rerun-of', path.join(root, 'rerun'), '--out', path.join(root, 'merged')];
    expect(merge(argv)).toMatchObject({ code: 0 });
    const raw = ['runs.jsonl', 'plan.json', 'off-pin.json'].map((f) => sha(path.join(root, 'merged', f)));
    put(path.join(first, 'run', 'runs.regraded.jsonl'), `${jsonl(regradedOf(records))}\n`);
    expect(merge([...argv, '--regraded'])).toMatchObject({ code: 0 });
    const out = path.join(root, 'merged');
    expect(['runs.jsonl', 'plan.json', 'off-pin.json'].map((f) => sha(path.join(out, f)))).toEqual(raw);
    const regradedFirst = path.join(first, 'run', 'runs.regraded.jsonl');
    const kept = fs.readFileSync(regradedFirst, 'utf8').split('\n').filter(Boolean).filter((l) => JSON.parse(l).seed !== 2);
    expect(fs.readFileSync(path.join(out, 'runs.regraded.jsonl'), 'utf8')).toBe(kept.map((l) => `${l}\n`).join(''));
    expect(JSON.parse(fs.readFileSync(path.join(out, 'off-pin.regraded.json'), 'utf8')).runs).toEqual([{ dir: out, file: 'runs.regraded.jsonl', sha256: sha(path.join(out, 'runs.regraded.jsonl')) }]);
    expect(JSON.parse(fs.readFileSync(path.join(out, 'merge.json'), 'utf8')).first).toEqual({ dir: path.join(first, 'run'), file: 'runs.regraded.jsonl', sha256: sha(regradedFirst) });
    expect(merge([...argv, '--regraded', '--first-runs', regradedFirst])).toMatchObject({ code: 1 });
  });
});

describe('z0-analyze on a round 2 grading', () => {
  const g = corpus();
  const task = g.records.find((r) => r.lessons.length > 0)!.taskId;
  const load = (grading: unknown) => {
    const dir = tmp('z0-g5r2-guard-');
    json(path.join(dir, 'grading.json'), grading);
    put(path.join(dir, 'runs.jsonl'), `${jsonl(g.records)}\n`);
    json(path.join(dir, 'plan.json'), g.plan);
    return () => analyze.loadInputs({ runs: [path.join(dir, 'runs.jsonl')], plan: [path.join(dir, 'plan.json')], offPin: [], prices: null, grading: path.join(dir, 'grading.json'), dropList: null, out: null, design: 'r4' }, dir);
  };
  const base = { ...GRADING, g5: { readerRound: 2, pass: 'postfix' } };
  const drops = { droppedTasks: [task], parserDroppedLessons: ['L1'], supersedes: {} };

  it('stops on a round 2 or post-fix grading with no droppedTasks, at the top or in a folder, and on a dropped task no record holds', () => {
    expect(load({ ...base })).toThrow(/needs droppedTasks, parserDroppedLessons/);
    expect(load({ ...GRADING, g5: { folders: [{ g5: { readerRound: 2 } }] } })).toThrow(/needs droppedTasks/);
    expect(load({ ...GRADING, g5: { folders: [{ g5: { readerRound: 1, pass: 'postfix' } }] } })).toThrow(/needs droppedTasks/);
    expect(load({ ...base, ...drops, droppedTasks: ['no-such-task'] })).toThrow(/dropped task no-such-task is in no record/);
    expect(load({ ...base, ...drops })().grading.droppedTasks).toEqual([task]);
    expect(load({ ...GRADING, g5: { readerRound: 1 } })().grading.g5.readerRound).toBe(1);
  });

  it('prints the dropped lesson and task counts in a blind read', () => {
    const a = loose(analyze.analyzeZ0(parse(g.records), readInputs(g, { unblind: false })));
    const codes = Object.fromEntries(a.filtered.arms.map((arm: string, i: number) => [arm, `K${i + 1}`]));
    const text = analyze.renderText(analyze.buildReport(a, { warnings: [], grading: { ...GRADING, ...drops } }, STAT, codes, []), R4);
    expect(text).toMatch(/^G5 round 2 drops: 1 lessons and 1 tasks left every arm and seed$/m);
  });

  it('reads the drift on the raw twins of the regraded records, and prints the dropped tasks\' share of each arm\'s spend', () => {
    const regraded = g.records.map((r) => (r.arm === 'O1' && r.lessons.length > 0 ? finalFailed(r) : r));
    const dir = workspace(g, { 'runs.regraded.jsonl': jsonl(regraded) });
    const argv = R4_ARGV.map((a) => (a === 'runs.jsonl' ? 'runs.regraded.jsonl' : a));
    const inputs = analyze.loadAnalyzeInputs(analyze.parseArgs(argv), dir);
    const o1 = inputs.records.find((r: any) => r.arm === 'O1');
    expect(inputs.rawTwins.get(cellKey(o1)).resolved).toBe(g.records.find((r) => cellKey(r) === cellKey(o1))!.resolved);
    expect(g.records.find((r) => cellKey(r) === cellKey(o1))!.resolved).toBe(true);
    const led = path.join(dir, 'ledger');
    put(path.join(led, 'runs.jsonl'), [{ arm: 'O1', taskId: 't1', costUsd: 5 }, { arm: 'O1', taskId: 't2', costUsd: 7 }, { arm: 'S1', taskId: 't1', costUsd: 4 }].map((r) => JSON.stringify(r)).join('\n'));
    expect(analyze.droppedSpendShares([led], ['t1'], R4, { ...SPEND, S5: 0 })).toEqual({ O1: 0.05, S0: 0, S1: 0.1, S2: 0, S4: 0, S5: null });
    const read = (twins: unknown) => loose(analyze.analyzeZ0(inputs.records, {
      ...inputs, ...STAT, rawTwins: twins, unblind: true, refuse: () => null, spend: () => SPEND, droppedSpend: (s: Record<string, number>) => analyze.droppedSpendShares([led], ['t1'], R4, s),
    }));
    const [raw, none] = [read(inputs.rawTwins), read(null)];
    expect(raw.hypotheses.drift.resolve.estimate).toBeGreaterThan(none.hypotheses.drift.resolve.estimate + 0.3);
    expect(raw.hypotheses.estimates).toEqual(none.hypotheses.estimates);
    const text = analyze.renderText(analyze.buildReport(raw, { warnings: [], grading: GRADING }, STAT, null, []), R4);
    expect(text).toMatch(/^ {2}dropped tasks' share of each arm's recorded spend \(discarded work, kept in the spend above and in the drift\): O1 5\.0%, S0 0\.0%, S1 10\.0%/m);
  });
});
