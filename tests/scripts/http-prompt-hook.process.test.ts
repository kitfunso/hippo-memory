import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { benchStores, fakeBenchRepo, type ServePlan } from '../_helpers/fake-hook-bench.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';

const BENCH = resolve('benchmarks/speed/http-prompt-hook.mjs');
const RUN_MS = 120_000;
const TIMING_BUDGET = { HIPPO_PROMPT_RECALL_MS: '200' };

const FAKE_PROMPTS = {
  first: 'first',
  steady: ['steady 0', 'steady 1'],
  fresh: Array.from({ length: 10 }, (_, i) => `fresh ${i}`),
  recallOff: ['recall off 0', 'recall off 1'],
};
type FakePrompts = typeof FAKE_PROMPTS;

const RECALL_TURNS = [
  'first:0',
  ...FAKE_PROMPTS.steady.map((_, i) => `steady:${i}`),
  ...FAKE_PROMPTS.fresh.map((_, i) => `fresh:${i}`),
];

interface Recorded {
  readonly ledger: Record<string, Record<string, unknown[][]>>;
}

interface Verdict {
  readonly parity?: boolean;
  readonly failedTurns: number;
  readonly recallMissing?: number;
  readonly recallLate?: number;
  readonly recallBudgetMs?: number;
  readonly recallOff?: unknown;
  readonly void: boolean;
}

type BenchRun = ReturnType<typeof spawnSync> & { readonly stdout: string; readonly stderr: string };

function fakeBuildBench(
  root: string,
  plan: ServePlan,
  env: Readonly<Record<string, string>>,
  args: (prompts: string) => readonly string[],
  prompts: FakePrompts = FAKE_PROMPTS,
): BenchRun {
  const repo = fakeBenchRepo(root, 'build', { working: true, plan });
  const bench = join(repo, 'benchmarks', 'speed', 'http-prompt-hook.mjs');
  copyFileSync(BENCH, bench);
  const promptsFile = join(root, 'prompts.json');
  writeFileSync(promptsFile, JSON.stringify({ prompts }));
  return spawnSync(process.execPath, [bench, benchStores(root), ...args(promptsFile)], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: RUN_MS,
    windowsHide: true,
  });
}

function fakeStep(
  root: string,
  step: 'parity' | 'time',
  plan: ServePlan,
  prompts: FakePrompts = FAKE_PROMPTS,
): BenchRun {
  const parity = join(root, 'parity.json');
  writeFileSync(parity, JSON.stringify({ parity: true, recalledTurns: RECALL_TURNS }));
  const stepArgs = step === 'time' ? ['--step', 'time', '--parity', parity] : ['--step', 'parity'];
  return fakeBuildBench(root, plan, TIMING_BUDGET, (file) => ['2', ...stepArgs, '--prompts', file], prompts);
}

function fakeTiming(root: string, plan: ServePlan, prompts: FakePrompts = FAKE_PROMPTS): Verdict {
  const ran = fakeStep(root, 'time', plan, prompts);
  if (ran.status !== 0) throw new Error(`bench exited ${ran.status}: ${ran.stderr}`);
  return JSON.parse(ran.stdout);
}

function fakeBoth(root: string, plan: ServePlan, env: Readonly<Record<string, string>>): Verdict {
  const ran = fakeBuildBench(root, plan, env, (file) => ['2', '--prompts', file]);
  if (ran.status !== 0) throw new Error(`bench exited ${ran.status}: ${ran.stderr}`);
  return JSON.parse(ran.stdout);
}

function fakeRuns(root: string): string[] {
  return readFileSync(join(root, 'build', 'runs.log'), 'utf8')
    .trim()
    .split('\n');
}

interface RecordedRun {
  readonly record: Recorded;
  readonly verdict: Verdict;
}

function recordedRun(stores: string, file: string): RecordedRun {
  const ran = spawnSync(process.execPath, [BENCH, stores, '1', '--record', file], {
    encoding: 'utf8',
    timeout: RUN_MS,
    windowsHide: true,
  });
  if (ran.status !== 0) throw new Error(`bench exited ${ran.status}: ${ran.stderr}`);
  return { record: JSON.parse(readFileSync(file, 'utf8')), verdict: JSON.parse(ran.stdout) };
}

describe('http-prompt-hook bench', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('http-prompt-hook-bench', { init: false });
  });
  afterEach(() => {
    removeDir(root);
  });

  it(
    'checks parity, then records the delivery events of each turn, the same on two runs of one build',
    { timeout: RUN_MS * 2 },
    () => {
      const stores = benchStores(root);
      const first = recordedRun(stores, join(root, 'first.json'));
      const second = recordedRun(stores, join(root, 'second.json'));
      expect(first.verdict).toMatchObject({ parity: true, failedTurns: 0, recallMissing: 0 });
      const events = Object.values(first.record.ledger).flatMap((db) => db['delivery_events'] ?? []);
      expect(events.length).toBeGreaterThan(0);
      expect(second.record.ledger).toEqual(first.record.ledger);
    },
  );

  it('fails the parity step on a slow setup whose first reply is missing its recall block', { timeout: RUN_MS }, () => {
    const ran = fakeStep(root, 'parity', { slow: [0], slowMs: 400, pinsAlone: [0] });
    expect(ran.stderr).toContain('parity failed');
    expect(ran.status).toBe(1);
  });

  it(
    'passes the parity step on a first recall slower than the timing budget, since the step lifts the recall deadline',
    { timeout: RUN_MS },
    () => {
      const ran = fakeStep(root, 'parity', { late: [0], lateMs: 400 });
      expect(ran.status, ran.stderr).toBe(0);
      expect(JSON.parse(ran.stdout)).toEqual({
        parity: true,
        contextChars: expect.any(Number),
        cliHookMs: expect.any(Number),
        recalledTurns: RECALL_TURNS,
      });
      expect(fakeRuns(root)).toEqual(['context', 'context', 'serve']);
    },
  );

  it('stops the parity step on a CLI failure before it starts any server', { timeout: RUN_MS }, () => {
    const ran = fakeStep(root, 'parity', { cliFails: true });
    expect(ran.stderr).toContain('hippo context exited 1');
    expect(ran.stderr).not.toContain('hippo serve exited');
    expect(ran.status).toBe(1);
    expect(fakeRuns(root)).toEqual(['context']);
  });

  it(
    'passes the parity step under a request deadline shorter than its first reply, and keeps that deadline for the timed turns',
    { timeout: RUN_MS },
    () => {
      const shortRequest = { ...TIMING_BUDGET, HIPPO_REQUEST_DEADLINE_MS: '100' };
      const verdict = fakeBoth(root, { late: [0], lateMs: 400 }, shortRequest);
      expect(verdict).toMatchObject({ parity: true, recalledTurns: RECALL_TURNS, failedTurns: 1, void: true });
    },
  );

  it(
    'voids a timing run whose store worker missed a deadline inside the recall budget and paused recall',
    { timeout: RUN_MS },
    () => {
      const pausedTurns = FAKE_PROMPTS.steady.length - 1 + FAKE_PROMPTS.fresh.length;
      expect(fakeBoth(root, { workerMiss: 2 }, TIMING_BUDGET)).toMatchObject({
        parity: true,
        recalledTurns: RECALL_TURNS,
        failedTurns: 0,
        recallFailed: 0,
        recallLate: 0,
        recallMissing: pausedTurns,
        void: true,
      });
    },
  );

  it('keeps a run with every recall block the parity step saw', { timeout: RUN_MS }, () => {
    expect(fakeTiming(root, {})).toMatchObject({ failedTurns: 0, recallMissing: 0, recallLate: 0, void: false });
  });

  it('voids a timing run whose first request failed', { timeout: RUN_MS }, () => {
    expect(fakeTiming(root, { failFirst: true })).toMatchObject({ failedTurns: 1, recallMissing: 1, void: true });
  });

  it(
    'voids a timing run whose first recall took the whole budget and sent the pins alone, with no server line to read',
    { timeout: RUN_MS },
    () => {
      const verdict = fakeTiming(root, { late: [0], lateMs: 400 });
      expect(verdict).toMatchObject({
        failedTurns: 0,
        recallBudgetMs: 200,
        recallLate: 1,
        recallMissing: 1,
        void: true,
      });
      expect(verdict.parity).toBeUndefined();
    },
  );

  it(
    'counts a recall turn that took the whole recall budget, and not a slow recall-off turn',
    { timeout: RUN_MS },
    () => {
      const lastRecallOffTurn = 1 + FAKE_PROMPTS.steady.length + FAKE_PROMPTS.fresh.length + 1;
      const plan = { late: [2], lateMs: 400, slow: [lastRecallOffTurn], slowMs: 400 };
      expect(fakeTiming(root, plan)).toMatchObject({ failedTurns: 0, recallLate: 1, recallMissing: 1, void: true });
    },
  );

  it('gives an empty phase no median instead of failing the run', { timeout: RUN_MS }, () => {
    const verdict = fakeTiming(root, {}, { ...FAKE_PROMPTS, recallOff: [] });
    expect(verdict.recallOff).toEqual({ n: 0, median: null, p90: null });
  });

  it.each([
    [['2', '--record'], '--record needs a value'],
    [['2', '--prompts'], '--prompts needs a value'],
    [['2', '--step'], '--step needs a value'],
    [['2', '--parity'], '--parity needs a value'],
    [['2', '--record', '--prompts', 'prompts.json'], '--record needs a value'],
    [['2', '--step', 'both'], '--step takes parity or time'],
    [['2', '--step', 'time'], '--step time and --parity <file> go together'],
    [['2', '--parity', 'parity.json'], '--step time and --parity <file> go together'],
    [['0'], 'steady turns must be a positive integer'],
    [['2.5'], 'steady turns must be a positive integer'],
    [['ten'], 'steady turns must be a positive integer'],
  ])('refuses %j', { timeout: RUN_MS }, (args, problem) => {
    const ran = fakeBuildBench(root, {}, {}, () => args);
    expect(ran.stderr).toContain(problem);
    expect(ran.status).toBe(2);
  });
});
