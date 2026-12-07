/**
 * J2 availability-bias — api.recall integration tests.
 *
 * Guards the two HIGH issues codex-review-critic caught at review round 1:
 *  - api.recall computes the hint over the SCOPE-FILTERED pool (`entries`), NOT
 *    the raw `all` load, so private / cross-scope rows never inflate the signal
 *    or leak hidden pool shape (HIGH-2).
 *  - api.recall does NOT compute/emit when opts.suppressAvailabilityHint is set
 *    (the MCP pipeline computes its own), so one recall never double-emits the
 *    audit op (HIGH-1).
 * Plus env-gate + audit-emission + result-immutability wiring.
 *
 * Real DB throughout (project convention).
 */

import type { FullContext } from '../_helpers/api-ctx.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { createMemory } from '../../src/entry/memory.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { Layer } from '../../src/base/memory/entry.js';
import { retrieve } from '../../src/api/index.js';
import { makeRoot } from '../_helpers/make-root.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { writeEntry, apiCtx } = sessionPerTest();

function ctxFor(root: string): FullContext {
  return apiCtx(root, 'default', { subject: 'cli', role: 'admin' });
}
function countAuditOps(root: string, op: string): number {
  const db = openHippoDb(root);
  try {
    // SAFETY: SELECT COUNT(*) AS n always returns exactly one row with a numeric n column.
    const row = db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE op = ?`).get(op) as { n: number };
    return row.n;
  } finally {
    closeHippoDb(db);
  }
}

/** Seed a query-matching memory with a controllable age (days) + optional scope.
 *  createMemory fixes created=now; we override it before writeEntry to age the row.
 *  last_retrieved stays recent so the row is not decayed out of recall. */
function seedAged(root: string, content: string, ageDays: number, scope?: string, atMs = Date.now()): string {
  const options: Parameters<typeof createMemory>[1] = {
    baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
    layer: Layer.Buffer,
    confidence: 'observed',
    kind: 'raw',
    tenantId: 'default',
  };
  if (scope !== undefined) options.scope = scope;
  const mem = createMemory(content, options);
  mem.created = new Date(atMs - ageDays * 86_400_000).toISOString();
  writeEntry(root, mem);
  return mem.id;
}

// Strong match carries all 3 query tokens; weak match carries 1. BM25 ranks the
// recent strong-match cluster into the top-K, leaving the older weak matches in
// the pool but out of the returned slice.
const QUERY = 'zephyr quasar nimbus';
function seedFiringFixture(root: string, atMs = Date.now()): void {
  for (let i = 0; i < 4; i++) seedAged(root, `zephyr quasar nimbus recent ${i}`, 0, undefined, atMs);
  for (let i = 0; i < 6; i++) seedAged(root, `zephyr older weak ${i}`, 40, undefined, atMs);
}

describe('api.recall availabilityHint', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('j2-api');
    vi.stubEnv('HIPPO_AVAILABILITY', undefined);
  });

  it('fires and emits exactly one audit row on a recency-biased recall', async () => {
    seedFiringFixture(root);
    const result = await retrieve(ctxFor(root), { query: QUERY, window: { limit: 4 } });
    expect(result.availabilityHint!.recentCount).toBe(4);
    expect(result.availabilityHint!.returnedCount).toBe(4);
    expect(result.availabilityHint!.olderCandidatesPassedOver).toBeGreaterThanOrEqual(3);
    expect(result.availabilityHint!.source).toBe('j2-recency');
    expect(countAuditOps(root, 'recall_availability_detected')).toBe(1);
  });

  it('measures ages at the root clock, so a clock stopped in 2020 still gets the hint', async () => {
    const stopped = '2020-01-02T00:00:00.000Z';
    vi.stubEnv('HIPPO_FAKE_NOW', stopped);
    seedFiringFixture(root, Date.parse(stopped));
    const result = await retrieve(ctxFor(root), { query: QUERY, window: { limit: 4 } });
    expect(result.availabilityHint?.recentCount).toBe(4);
    expect(result.availabilityHint?.olderCandidatesPassedOver).toBeGreaterThanOrEqual(3);
  });

  it('the root turning availability off (HIPPO_AVAILABILITY=off) suppresses the hint and the audit', async () => {
    seedFiringFixture(root);
    const ctx = ctxFor(root);
    const off = { ...ctx, config: { ...ctx.config, runtime: { availabilityHint: false } } };
    const result = await retrieve(off, { query: QUERY, window: { limit: 4 } });
    expect(result.availabilityHint).toBeUndefined();
    expect(countAuditOps(root, 'recall_availability_detected')).toBe(0);
  });

  it('opts.suppressAvailabilityHint suppresses hint + audit (MCP double-emit guard)', async () => {
    seedFiringFixture(root);
    const result = await retrieve(ctxFor(root), {
      query: QUERY,
      window: { limit: 4 },
      hints: { suppressAvailabilityHint: true },
    });
    expect(result.availabilityHint).toBeUndefined();
    expect(countAuditOps(root, 'recall_availability_detected')).toBe(0);
  });

  it('counts only scope-eligible olds: private rows excluded from the pool (HIGH-2 guard)', async () => {
    for (let i = 0; i < 4; i++) seedAged(root, `zephyr quasar nimbus recent ${i}`, 0);
    for (let i = 0; i < 6; i++) seedAged(root, `zephyr older weak public ${i}`, 40);
    for (let i = 0; i < 3; i++) seedAged(root, `zephyr older weak private ${i}`, 40, 'slack:private:x');
    // No scope on the recall = default-deny private rows. With the fix (pool=entries)
    // only the 6 public olds count; the buggy pool=all would have counted 9.
    const result = await retrieve(ctxFor(root), { query: QUERY, window: { limit: 4 } });
    expect(result.availabilityHint!.olderCandidatesPassedOver).toBe(6);
  });

  it('does not change result ordering (soft warning only)', async () => {
    seedFiringFixture(root);
    const withHint = await retrieve(ctxFor(root), { query: QUERY, window: { limit: 4 } });
    vi.stubEnv('HIPPO_AVAILABILITY', 'off');
    const without = await retrieve(ctxFor(root), { query: QUERY, window: { limit: 4 } });
    expect(withHint.results.map((r) => r.id)).toEqual(without.results.map((r) => r.id));
  });
});
