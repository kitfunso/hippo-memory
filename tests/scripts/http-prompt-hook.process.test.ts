import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { benchStores, fakeBenchRepo } from '../_helpers/fake-hook-bench.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';

const BENCH = resolve('benchmarks/speed/http-prompt-hook.mjs');
const RUN_MS = 120_000;

const FAKE_PROMPTS = {
  first: 'first',
  steady: ['steady 0', 'steady 1'],
  fresh: Array.from({ length: 10 }, (_, i) => `fresh ${i}`),
  recallOff: ['recall off 0', 'recall off 1'],
};

interface Recorded {
  readonly ledger: Record<string, Record<string, unknown[][]>>;
}

interface Verdict {
  readonly failedTurns: number;
  readonly recallLate?: number;
  readonly recallOverBudget?: number;
  readonly recallBudgetMs?: number;
  readonly void: boolean;
}

interface ServePlan {
  readonly failFirst?: boolean;
  readonly slow?: readonly number[];
  readonly slowMs?: number;
  readonly late?: readonly number[];
  readonly pinsAlone?: readonly number[];
}

type BenchRun = ReturnType<typeof spawnSync> & { readonly stdout: string; readonly stderr: string };

function fakeBuildBench(
  root: string,
  plan: ServePlan,
  env: Readonly<Record<string, string>>,
  args: (prompts: string) => readonly string[],
): BenchRun {
  const repo = fakeBenchRepo(root, 'build', { working: true });
  const bench = join(repo, 'benchmarks', 'speed', 'http-prompt-hook.mjs');
  copyFileSync(BENCH, bench);
  const prompts = join(root, 'prompts.json');
  writeFileSync(prompts, JSON.stringify({ prompts: FAKE_PROMPTS }));
  return spawnSync(process.execPath, [bench, benchStores(root), ...args(prompts)], {
    env: { ...process.env, ...env, FAKE_SERVE_PLAN: JSON.stringify(plan) },
    encoding: 'utf8',
    timeout: RUN_MS,
    windowsHide: true,
  });
}

function fakeBuildRun(root: string, plan: ServePlan, env: Readonly<Record<string, string>> = {}): Verdict {
  const ran = fakeBuildBench(root, plan, env, (prompts) => ['2', '--prompts', prompts]);
  if (ran.status !== 0) throw new Error(`bench exited ${ran.status}: ${ran.stderr}`);
  return JSON.parse(ran.stdout);
}

function recordedRun(stores: string, file: string): Recorded {
  const ran = spawnSync(process.execPath, [BENCH, stores, '1', '--record', file], {
    encoding: 'utf8',
    timeout: RUN_MS,
    windowsHide: true,
  });
  if (ran.status !== 0) throw new Error(`bench exited ${ran.status}: ${ran.stderr}`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

describe('http-prompt-hook bench', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('http-prompt-hook-bench', { init: false });
  });
  afterEach(() => {
    removeDir(root);
  });

  it('records the delivery events of each turn, the same on two runs of one build', { timeout: RUN_MS * 2 }, () => {
    const stores = benchStores(root);
    const first = recordedRun(stores, join(root, 'first.json'));
    const second = recordedRun(stores, join(root, 'second.json'));
    const events = Object.values(first.ledger).flatMap((db) => db['delivery_events'] ?? []);
    expect(events.length).toBeGreaterThan(0);
    expect(second.ledger).toEqual(first.ledger);
  });

  it('voids a run whose first request failed, though a failed reply reads as no context', { timeout: RUN_MS }, () => {
    expect(fakeBuildRun(root, { failFirst: true })).toMatchObject({ parity: false, failedTurns: 1, void: true });
  });

  it(
    'voids a run whose first recall the server reports late, and skips parity on its pins-alone reply',
    { timeout: RUN_MS },
    () => {
      const verdict = fakeBuildRun(root, { late: [0], slow: [0], slowMs: 400 }, { HIPPO_PROMPT_RECALL_MS: '200' });
      expect(verdict).toMatchObject({ parity: false, failedTurns: 0, recallLate: 1, void: true });
    },
  );

  it(
    'fails parity when a slow setup kept the first reply past the recall budget, its recall was on time and its recall block is missing',
    { timeout: RUN_MS },
    () => {
      const plan = { slow: [0], slowMs: 400, pinsAlone: [0] };
      const ran = fakeBuildBench(root, plan, { HIPPO_PROMPT_RECALL_MS: '200' }, (prompts) => [
        '2',
        '--prompts',
        prompts,
      ]);
      expect(ran.stderr).toContain('parity failed');
      expect(ran.status).toBe(1);
    },
  );

  it(
    'voids a run with a recall turn that took the whole recall budget, the one sign a build gives when it does not report a late recall',
    {
      timeout: RUN_MS,
    },
    () => {
      const lastRecallOffTurn = 1 + FAKE_PROMPTS.steady.length + FAKE_PROMPTS.fresh.length + 1;
      const plan = { slow: [2, lastRecallOffTurn], slowMs: 400, pinsAlone: [2] };
      const verdict = fakeBuildRun(root, plan, { HIPPO_PROMPT_RECALL_MS: '200' });
      expect(verdict).toMatchObject({
        failedTurns: 0,
        recallBudgetMs: 200,
        recallLate: 0,
        recallOverBudget: 1,
        void: true,
      });
    },
  );

  it.each(['--record', '--prompts'])('refuses a trailing %s with no file', { timeout: RUN_MS }, (flag) => {
    const ran = fakeBuildBench(root, {}, {}, () => ['2', flag]);
    expect(ran.stderr).toContain(`${flag} needs a file`);
    expect(ran.status).toBe(2);
  });

  it('reads a late first recall from the real server log by request id', { timeout: RUN_MS }, () => {
    const ran = spawnSync(process.execPath, [BENCH, benchStores(root), '1'], {
      env: { ...process.env, HIPPO_PROMPT_RECALL_MS: '1' },
      encoding: 'utf8',
      timeout: RUN_MS,
      windowsHide: true,
    });
    expect(ran.status, ran.stderr).toBe(0);
    expect(JSON.parse(ran.stdout)).toMatchObject({ parity: false, failedTurns: 0, recallLate: 1, void: true });
  });
});
