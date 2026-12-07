import { describe, it, expect, beforeEach, vi } from 'vitest';
import { makeRoot } from '../_helpers/make-root.js';
import { arr, both, forAll, int, pick } from '../_helpers/property.js';
import { wmPush, wmRead, wmClear } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

sessionPerTest();

// The store's per-scope cap; a literal here so a change to it fails these tests on purpose.
const WM_MAX_ENTRIES = 20;
const CLOCK_START = Date.parse('2026-10-20T00:00:00.000Z');

const PUSHES = arr(both(pick([0, 0.25, 0.5, 1]), int(0, 2)), WM_MAX_ENTRIES + 1, WM_MAX_ENTRIES + 10);

function survivors(importances: readonly number[]): string[] {
  return importances
    .map((importance, index) => ({ importance, index }))
    .sort((a, b) => b.importance - a.importance || b.index - a.index)
    .slice(0, WM_MAX_ENTRIES)
    .map(({ index }) => `push-${index}`)
    .sort();
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = makeRoot('wm-test');
});

describe('bounded buffer eviction', () => {
  it('keeps the highest importance and the newest of equal importance at any clock tie', async () => {
    let scopeCount = 0;
    await forAll(0x5ee1, 25, PUSHES, async (pushes) => {
      const scope = `run-${scopeCount++}`;
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        let now = CLOCK_START;
        for (const [index, [importance, tick]] of pushes.entries()) {
          now += tick;
          vi.setSystemTime(now);
          await wmPush(tmpDir, { scope, content: `push-${index}`, importance });
        }
      } finally {
        vi.useRealTimers();
      }
      const kept = await wmRead(tmpDir, { scope, limit: 100 });
      expect(kept.map((item) => item.content).sort()).toEqual(survivors(pushes.map(([importance]) => importance)));
    });
  });
});

describe('tenant scoping', () => {
  it('shows each tenant only its own pushes after any pushes and clears in one scope', async () => {
    const tenants = ['acme', 'globex', 'default'] as const;
    const ops = arr(both(pick(tenants), pick(['push', 'push', 'clear'] as const)), 1, 10);
    let run = 0;
    await forAll(0x0647, 20, ops, async (list) => {
      const scope = `tenant-run-${run++}`;
      const model = new Map<string, string[]>(tenants.map((t) => [t, []]));
      for (const [index, [tenantId, op]] of list.entries()) {
        if (op === 'clear') {
          expect(await wmClear(tmpDir, { scope, tenantId })).toBe(model.get(tenantId)!.length);
          model.set(tenantId, []);
        } else {
          await wmPush(tmpDir, { scope, content: `${tenantId}-${index}`, tenantId });
          model.get(tenantId)!.push(`${tenantId}-${index}`);
        }
      }
      for (const tenantId of tenants) {
        const seen = await wmRead(tmpDir, { scope, tenantId, limit: 100 });
        expect(seen.map((item) => item.content).sort()).toEqual([...model.get(tenantId)!].sort());
      }
    });
  });
});
