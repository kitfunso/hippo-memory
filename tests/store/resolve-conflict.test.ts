/**
 * Tests for conflict resolution: hippo resolve <id> --keep <memory_id>
 */

import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { conflictResolve } from '../../src/api/index.js';
import { BadRequestError, NotFoundError } from '../../src/base/errors/api-errors.js';
import { makeRoot } from '../_helpers/make-root.js';
import { both, forAll, just, map, oneOf, pick, str } from '../_helpers/property.js';
import { replaceDetectedConflicts, listMemoryConflicts } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

/** Sleep and decay here run on the pre-1.46 7-day base, so memories fade within the test's horizon. */
const createMemory7 = (content: string, options: Parameters<typeof createMemory>[1] = {}) =>
  createMemory(content, { baseHalfLifeDays: 7, ...options });

let tmpDir: string;
const { writeEntry, readEntry, sqliteStore, apiCtx } = sessionPerTest();
const RESOLVED_AT = '2026-02-02T02:02:02.000Z';

beforeEach(() => {
  tmpDir = makeRoot('resolve');
});

afterAll(() => {
  // Clean up any leftover temp dirs
});

async function seedConflict() {
  const a = createMemory7('Always use semicolons in PowerShell', { tags: ['powershell', 'windows'] });
  const b = createMemory7('Use && to chain commands in PowerShell', { tags: ['powershell', 'windows'] });
  writeEntry(tmpDir, a);
  writeEntry(tmpDir, b);

  replaceDetectedConflicts(tmpDir, [
    {
      memoryAId: a.id,
      memoryBId: b.id,
      reason: 'Contradictory advice about PowerShell chaining operators',
      score: 0.85,
    },
  ]);

  const conflicts = await listMemoryConflicts(tmpDir, 'open');
  expect(conflicts.length).toBe(1);

  return { aId: a.id, bId: b.id, conflictId: conflicts[0].id };
}

const resolve = (conflictId: number, keepId: string, opts: { forget?: boolean; tenantId?: string } = {}) =>
  conflictResolve(apiCtx(tmpDir, opts.tenantId ?? 'default'), conflictId, { keepId, forget: opts.forget });

describe('resolveConflict', () => {
  it('resolves conflict and deletes loser when --forget is set', async () => {
    const { aId, bId, conflictId } = await seedConflict();

    expect((await resolve(conflictId, aId, { forget: true })).loserId).toBe(bId);

    // Loser should be deleted
    const deleted = readEntry(tmpDir, bId);
    expect(deleted).toBeNull();

    // Winner should still exist
    const winner = readEntry(tmpDir, aId);
    expect(winner).not.toBeNull();
  });

  it('resolves cleanly when a side holds arbitrary corrupt or non-array conflicts_with_json', async () => {
    const corrupt = oneOf([
      just('{not json'),
      just('[1, 2'),
      just('{}'),
      just('42'),
      just('"oops"'),
      map(str('{[":,x', 1, 8), (s) => (s === '[]' || s === '""' ? '{' : s)),
    ]);
    await forAll(0x5201, 20, both(corrupt, pick(['kept', 'loser'] as const)), async ([rawJson, side]) => {
      const { aId, bId, conflictId } = await seedConflict();
      const db = openHippoDb(tmpDir);
      try {
        db.prepare('UPDATE memories SET conflicts_with_json = ? WHERE id = ?').run(
          rawJson,
          side === 'kept' ? aId : bId,
        );
      } finally {
        closeHippoDb(db);
      }
      const outcome = await resolve(conflictId, aId).then(
        (value) => value,
        (error: Error) => `threw ${error.name}`,
      );
      expect(outcome).toEqual({ conflictId, keptId: aId, loserId: bId });
      expect(readEntry(tmpDir, bId)!.conflictsWith).not.toContain(aId);
      expect(readEntry(tmpDir, aId)!.conflictsWith).toEqual([]);
    });
  });

  it('writes nothing when a side no longer holds the scope the api decided on', async () => {
    const { aId, bId, conflictId } = await seedConflict();
    const resolved = await sqliteStore(tmpDir).conflicts.resolve('default', {
      conflictId,
      keep: { id: aId, scope: null },
      loser: { id: bId, scope: 'personal:private:moved' },
      fate: { kind: 'remove' },
      actor: 'cli',
      reason: 'scope moved',
      at: RESOLVED_AT,
    });
    expect(resolved).toBe(false);
    expect(readEntry(tmpDir, bId)).not.toBeNull();
    expect(await listMemoryConflicts(tmpDir, 'open')).toHaveLength(1);
  });

  it("a reject fate removes the value's copies its ownScope may touch, in the same write, and keeps another person's", async () => {
    const { aId, bId, conflictId } = await seedConflict();
    const copyOf = (scope: string, owner: string | null = null) => {
      const copy = { ...createMemory7('Use && to chain commands in PowerShell', { tags: ['x'] }), scope, owner };
      writeEntry(tmpDir, copy);
      return copy.id;
    };
    const team = copyOf('team:shared');
    const mine = copyOf('personal:private:alice', 'alice');
    const theirs = copyOf('personal:private:bob', 'bob');
    const resolved = await sqliteStore(tmpDir).conflicts.resolve('default', {
      conflictId,
      keep: { id: aId, scope: null },
      loser: { id: bId, scope: null },
      fate: { kind: 'reject', ownScope: 'personal:private:alice' },
      actor: 'cli',
      reason: 'wrong',
      at: RESOLVED_AT,
    });
    expect(resolved).toBe(true);
    expect([bId, team, mine].map((id) => readEntry(tmpDir, id))).toEqual([null, null, null]);
    expect(readEntry(tmpDir, theirs)).not.toBeNull();
    expect(readEntry(tmpDir, aId)).not.toBeNull();
  });

  it('answers 400 when --keep ID is not part of the conflict', async () => {
    const { conflictId } = await seedConflict();
    await expect(resolve(conflictId, 'mem_unrelated')).rejects.toBeInstanceOf(BadRequestError);
    expect(await listMemoryConflicts(tmpDir, 'open')).toHaveLength(1);
  });
});

describe('conflict tenant isolation', () => {
  async function seedTenantConflict(tenant: string) {
    const a = createMemory7(`semicolons rule for ${tenant}`, { tenantId: tenant, tags: ['x'] });
    const b = createMemory7(`chaining rule for ${tenant}`, { tenantId: tenant, tags: ['x'] });
    writeEntry(tmpDir, a);
    writeEntry(tmpDir, b);
    replaceDetectedConflicts(tmpDir, [
      {
        memoryAId: a.id,
        memoryBId: b.id,
        reason: `contradictory advice for ${tenant}`,
        score: 0.8,
      },
    ]);
    const open = await listMemoryConflicts(tmpDir, 'open', tenant);
    expect(open.length).toBe(1);
    return { aId: a.id, bId: b.id, conflictId: open[0].id };
  }

  it('resolveConflict with a non-owning tenantId answers not-found and leaves the conflict open', async () => {
    const { aId, conflictId } = await seedTenantConflict('tenant-a');

    await expect(resolve(conflictId, aId, { tenantId: 'tenant-b' })).rejects.toBeInstanceOf(NotFoundError);

    // The conflict is untouched — still open for its real owner.
    expect((await listMemoryConflicts(tmpDir, 'open', 'tenant-a')).length).toBe(1);
  });

  it('replaceDetectedConflicts does not seed a foreign id into conflicts_with for a stale cross-tenant row', () => {
    // Seed a within-tenant conflict, then re-home one member to another tenant
    // so the existing conflict row becomes cross-tenant — simulating a row
    // persisted before this fix.
    const a = createMemory7('stale-row memory a', { tenantId: 'tenant-a', tags: ['x'] });
    const b = createMemory7('stale-row memory b', { tenantId: 'tenant-a', tags: ['x'] });
    writeEntry(tmpDir, a);
    writeEntry(tmpDir, b);
    replaceDetectedConflicts(tmpDir, [
      { memoryAId: a.id, memoryBId: b.id, reason: 'same-tenant at first', score: 0.8 },
    ]);
    expect(readEntry(tmpDir, a.id)!.conflictsWith).toContain(b.id);

    // Re-home b to tenant-b — the (a, b) conflict row is now cross-tenant.
    const db = openHippoDb(tmpDir);
    try {
      db.prepare(`UPDATE memories SET tenant_id = 'tenant-b' WHERE id = ?`).run(b.id);
    } finally {
      closeHippoDb(db);
    }

    // Re-run detection passing the same pair, so the row stays open and the
    // refMap rebuild — not the resolve-stale path — is what must exclude it.
    replaceDetectedConflicts(tmpDir, [{ memoryAId: a.id, memoryBId: b.id, reason: 'now cross-tenant', score: 0.8 }]);

    // a's conflicts_with must no longer carry b's id.
    expect(readEntry(tmpDir, a.id)!.conflictsWith).not.toContain(b.id);
  });
});

describe('replaceDetectedConflicts stale sweep', () => {
  const DETECTED_AT = '2026-01-01T00:00:00.000Z';
  const SWEPT_AT = '2026-02-01T00:00:00.000Z';

  function seedDetectedPair(): void {
    const a = createMemory7('sweep memory one', { tags: ['sweep'] });
    const b = createMemory7('sweep memory two', { tags: ['sweep'] });
    writeEntry(tmpDir, a);
    writeEntry(tmpDir, b);
    replaceDetectedConflicts(tmpDir, [{ memoryAId: a.id, memoryBId: b.id, reason: 'clash', score: 0.8 }], DETECTED_AT);
  }

  it('resolves an open conflict that is not detected again and stamps the refresh time', async () => {
    seedDetectedPair();
    replaceDetectedConflicts(tmpDir, [], SWEPT_AT);
    const swept = await listMemoryConflicts(tmpDir, '*');
    expect(swept).toHaveLength(1);
    expect(swept[0]).toMatchObject({ status: 'resolved', detectedAt: DETECTED_AT, updatedAt: SWEPT_AT });
  });
});
