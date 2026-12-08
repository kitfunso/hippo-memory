import { describe, expect, it } from 'vitest';
import { forget, memoryPin, outcome, retrieve, supersede } from '../../src/api/index.js';
import type { FullContext } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { forAll, int } from '../_helpers/property.js';

const { writeEntry, readEntry, apiCtx } = sessionPerTest();

const CHANGES = ['outcome', 'pin', 'supersede', 'forget'] as const;
type Change = (typeof CHANGES)[number];

async function applyChange(ctx: FullContext, change: Change, id: string, word: string): Promise<string | null> {
  if (change === 'outcome') await outcome(ctx, [id], true);
  if (change === 'pin') await memoryPin(ctx, id, true);
  if (change === 'forget') await forget(ctx, id);
  if (change !== 'supersede') return null;
  return (await supersede(ctx, id, `${word} the crane schedule moved to the night shift`)).newId;
}

function landingMidRank(ctx: FullContext, land: () => Promise<void>): FullContext {
  let landed = false;
  const searchRecallEntries: typeof ctx.store.searchRecallEntries = async (...args) => {
    const found = await ctx.store.searchRecallEntries(...args);
    if (!landed) {
      landed = true;
      await land();
    }
    return found;
  };
  return { ...ctx, store: { ...ctx.store, searchRecallEntries } };
}

describe('a recall that ranks a row another caller changes', () => {
  it('moves only the retrieval stats of the live row, so a change that lands while it ranks survives', async () => {
    const root = makeRoot('recall-live-row');
    const admin = () => apiCtx(root, 'default', { subject: 'cli', role: 'admin' });
    let run = 0;
    await forAll(0x8888, 3, int(0, 2), async (others) => {
      const seen = [];
      const expected = [];
      for (const change of CHANGES) {
        const word = `harbour${run++}`;
        const rows = Array.from({ length: others + 1 }, (_, i) => createMemory(`${word} crane schedule note ${i}`));
        for (const row of rows) writeEntry(root, row);
        const target = rows[0]!.id;
        let successor: string | null = null;
        const ctx = landingMidRank(admin(), async () => {
          successor = await applyChange(admin(), change, target, word);
        });
        const shown = await retrieve(ctx, { query: word }).then(
          (result) => result.results.length,
          (e: Error) => e.message,
        );
        const stats = (id: string) => {
          const live = readEntry(root, id);
          if (live === null) return null;
          const { retrievalCount, pinned, outcomePositive, supersededBy } = live;
          return { retrievalCount, pinned, outcomePositive, supersededBy: supersededBy ?? null };
        };
        seen.push({ change, shown, rows: rows.map((row) => stats(row.id)) });
        const untouched = { retrievalCount: 1, pinned: false, outcomePositive: 0, supersededBy: null };
        const changed = {
          outcome: { ...untouched, outcomePositive: 1 },
          pin: { ...untouched, pinned: true },
          supersede: { ...untouched, retrievalCount: 0, supersededBy: successor },
          forget: null,
        }[change];
        expected.push({ change, shown: rows.length, rows: rows.map((_, i) => (i === 0 ? changed : untouched)) });
      }
      expect(seen).toEqual(expected);
    });
  });
});
