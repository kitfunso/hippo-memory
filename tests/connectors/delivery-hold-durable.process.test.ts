// A hold on a signed delivery lives in hippo.db, so it survives a restart and a second handle, and expired holds do not pile up.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { arr, both, forAll, pick } from '../_helpers/property.js';

const TTL = 1000;
const TEST_MS = 25_000;
const DIST = join(import.meta.dirname, '..', '..', 'dist');
const STORE_URL = pathToFileURL(join(DIST, 'store', 'sqlite', 'store.js')).href;
const HOMES_URL = pathToFileURL(join(DIST, 'host', 'agent-homes.js')).href;

interface Step {
  readonly key: string;
  readonly claim: boolean;
  readonly nowMs: number;
}

type Answer = boolean | 'freed';

function serverLifetime(root: string, steps: readonly Step[], deadline: number): Answer[] {
  const timeout = deadline - Date.now();
  if (timeout <= 0) throw new Error(`the test ran past its ${TEST_MS} ms budget`);
  const script = `
    import { sqliteStore } from ${JSON.stringify(STORE_URL)};
    import { hippoHomeDir } from ${JSON.stringify(HOMES_URL)};
    const events = sqliteStore(${JSON.stringify(root)}, { globalRoot: hippoHomeDir() }).connectorEvents;
    const seen = [];
    for (const { key, claim, nowMs } of ${JSON.stringify(steps)}) {
      if (claim) seen.push(await events.claimDelivery({ connector: 'slack', key, nowMs, ttlMs: ${TTL} }));
      else seen.push(await events.releaseDelivery('slack', key).then(() => 'freed'));
    }
    process.stdout.write(JSON.stringify(seen));
  `;
  return JSON.parse(
    execFileSync(process.execPath, ['--input-type=module'], { input: script, encoding: 'utf8', timeout }),
  );
}

function holdRows(root: string): number {
  const db = openHippoDb(root);
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'delivery_hold:%'`).get() as { n: number };
    return row.n;
  } finally {
    closeHippoDb(db);
  }
}

function heldAsModelled(steps: readonly Step[]) {
  const holds = new Map<string, number>();
  const answers: Answer[] = [];
  for (const { key, claim, nowMs } of steps) {
    if (!claim) {
      holds.delete(key);
      answers.push('freed');
      continue;
    }
    for (const [held, until] of holds) if (until <= nowMs) holds.delete(held);
    const taken = !holds.has(key);
    if (taken) holds.set(key, nowMs + TTL);
    answers.push(taken);
  }
  return { answers, held: holds.size };
}

const STEP = both(both(pick(['a', 'b']), pick([true, true, false])), pick([0, TTL / 2, TTL]));

describe('claimDelivery', () => {
  it('answers each claim and release across server restarts as one hold per key that lasts its TTL', async () => {
    const deadline = Date.now() + TEST_MS;
    await forAll(0x4403, 4, arr(arr(STEP, 1, 3), 2, 3), async (lifetimes) => {
      const root = makeRoot('delivery-hold');
      try {
        let nowMs = 0;
        const timed = lifetimes.map((life) =>
          life.map(([[key, claim], after]): Step => {
            nowMs += after;
            return { key, claim, nowMs };
          }),
        );
        const answers = timed.flatMap((steps) => serverLifetime(root, steps, deadline));
        expect({ answers, held: holdRows(root) }).toEqual(heldAsModelled(timed.flat()));
      } finally {
        removeDir(root);
      }
    });
  });

  it('sweeps the holds that ran out, so the rows stay as many as the holds still live', () => {
    const deadline = Date.now() + TEST_MS;
    const root = makeRoot('delivery-hold');
    try {
      const steps = ['a', 'b', 'c'].map((key, i): Step => ({ key, claim: true, nowMs: i < 2 ? 0 : TTL }));
      expect({ answers: serverLifetime(root, steps, deadline), held: holdRows(root) }).toEqual({
        answers: [true, true, true],
        held: 1,
      });
    } finally {
      removeDir(root);
    }
  });
});
