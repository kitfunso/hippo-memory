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
  readonly recallBudgetMs?: number;
  readonly void: boolean;
}

interface ServePlan {
  readonly failFirst?: boolean;
  readonly slow?: readonly number[];
  readonly slowMs?: number;
}

function fakeBuildRun(root: string, plan: ServePlan, env: Readonly<Record<string, string>> = {}): Verdict {
  const repo = fakeBenchRepo(root, 'build', { working: true });
  const bench = join(repo, 'benchmarks', 'speed', 'http-prompt-hook.mjs');
  copyFileSync(BENCH, bench);
  const prompts = join(root, 'prompts.json');
  writeFileSync(prompts, JSON.stringify({ prompts: FAKE_PROMPTS }));
  const ran = spawnSync(process.execPath, [bench, benchStores(root), '2', '--prompts', prompts], {
    env: { ...process.env, ...env, FAKE_SERVE_PLAN: JSON.stringify(plan) },
    encoding: 'utf8',
    timeout: RUN_MS,
    windowsHide: true,
  });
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

  it('voids a run whose first turn took the whole recall budget and sent the pins alone', { timeout: RUN_MS }, () => {
    const verdict = fakeBuildRun(root, { slow: [0], slowMs: 400 }, { HIPPO_PROMPT_RECALL_MS: '200' });
    expect(verdict).toMatchObject({ parity: false, failedTurns: 0, recallLate: 1, void: true });
  });

  it(
    'voids a run with a recall turn that took the whole recall budget, the one sign of a recall that paused',
    {
      timeout: RUN_MS,
    },
    () => {
      const lastRecallOffTurn = 1 + FAKE_PROMPTS.steady.length + FAKE_PROMPTS.fresh.length + 1;
      const plan = { slow: [2, lastRecallOffTurn], slowMs: 400 };
      const verdict = fakeBuildRun(root, plan, { HIPPO_PROMPT_RECALL_MS: '200' });
      expect(verdict).toMatchObject({ failedTurns: 0, recallBudgetMs: 200, recallLate: 1, void: true });
    },
  );
});
