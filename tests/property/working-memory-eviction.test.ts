import { describe, expect, it, vi } from 'vitest';
import { makeRoot } from '../_helpers/make-root.js';
import { arr, both, forAll, int, pick } from '../_helpers/property.js';
import { wmPush, wmRead } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

sessionPerTest();

const WM_MAX_ENTRIES = 20;
const START = Date.parse('2026-10-20T00:00:00.000Z');

const PUSHES = arr(both(pick([0, 0.25, 0.5, 1]), int(0, 2)), WM_MAX_ENTRIES + 1, WM_MAX_ENTRIES + 10);

function survivors(importances: readonly number[]): string[] {
  return importances
    .map((importance, index) => ({ importance, index }))
    .sort((a, b) => b.importance - a.importance || b.index - a.index)
    .slice(0, WM_MAX_ENTRIES)
    .map(({ index }) => `push-${index}`)
    .sort();
}

describe('working memory eviction', () => {
  it('keeps the highest importance and the newest of equal importance at any clock tie', async () => {
    const home = makeRoot('wm-eviction-property');
    let scopeCount = 0;
    await forAll(0x5ee1, 25, PUSHES, async (pushes) => {
      const scope = `run-${scopeCount++}`;
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        let now = START;
        for (const [index, [importance, tick]] of pushes.entries()) {
          now += tick;
          vi.setSystemTime(now);
          await wmPush(home, { scope, content: `push-${index}`, importance });
        }
      } finally {
        vi.useRealTimers();
      }
      const kept = await wmRead(home, { scope, limit: 100 });
      expect(kept.map((item) => item.content).sort()).toEqual(survivors(pushes.map(([importance]) => importance)));
    });
  });
});
