import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { benchStores } from '../_helpers/fake-hook-bench.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';

const BENCH = resolve('benchmarks/speed/http-prompt-hook.mjs');
const RUN_MS = 120_000;

interface Recorded {
  readonly ledger: Record<string, Record<string, unknown[][]>>;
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
});
