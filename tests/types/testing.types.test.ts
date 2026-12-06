/** The types an integrator sees from `hippo-memory/testing` (src/entry/testing.ts): the eval kit, with no reset seams. */

import { describe, it, expect, expectTypeOf } from 'vitest';
import * as testing from '../../src/entry/testing.js';
import { closeHippoDb, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import type { DeliveryEventInput } from '../../src/base/session/delivery.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import type { TenantId } from '../../src/base/util/tenant.js';
import { bindHandleClock } from '../../src/store/sqlite/runtime/handle-clock.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';

describe('hippo-memory/testing entry types', () => {
  it('the eval kit takes a store folder', () => {
    expectTypeOf(testing.initStore).parameter(0).toEqualTypeOf<string>();
    expectTypeOf(testing.loadAllEntries).toEqualTypeOf<(hippoRoot: string) => MemoryEntry[]>();
    expectTypeOf(testing.loadEmbeddingIndex).toEqualTypeOf<(hippoRoot: string) => Record<string, number[]>>();
    expectTypeOf(testing.writeEntry).parameters.toEqualTypeOf<
      [hippoRoot: string, entry: MemoryEntry, opts?: testing.WriteEntryOptions]
    >();
    expectTypeOf(testing.loadRecallSearchEntries).parameters.toEqualTypeOf<
      [
        hippoRoot: string,
        query: string,
        limit: number | undefined,
        tenantId: TenantId,
        requestedScope?: string,
        explicitScopeMode?: 'exact' | 'additive',
        includeSuperseded?: boolean,
        originProjects?: string | readonly string[],
        ownScope?: string,
      ]
    >();
  });

  it('the snake_case forms take and return the wire keys', () => {
    expectTypeOf(testing.loadAllEntriesWire).toEqualTypeOf<(hippoRoot: string) => testing.MemoryWire[]>();
    expectTypeOf(testing.writeEntryWire).parameter(1).toEqualTypeOf<testing.MemoryWire>();
    expectTypeOf(testing.createMemoryWire).returns.toEqualTypeOf<testing.MemoryWire>();
  });

  it('the entry exports the eval kit with its typed-object saves, its ten snake_case forms and nine handle helpers', () => {
    expectTypeOf<keyof typeof testing>().toEqualTypeOf<
      | 'ambientSecretAdmit'
      | 'saveCustomerNote'
      | 'saveDecision'
      | 'savePolicy'
      | 'saveProjectBrief'
      | 'initStore'
      | 'embedMemory'
      | 'loadAllEntries'
      | 'loadEmbeddingIndex'
      | 'loadRecallSearchEntries'
      | 'writeEntry'
      | 'ambientSecretAdmitWire'
      | 'batchWriteAndDeleteWire'
      | 'calculateStrengthWire'
      | 'createMemoryWire'
      | 'embedMemoryWire'
      | 'hybridSearchWire'
      | 'isWorthSurfacingWire'
      | 'loadAllEntriesWire'
      | 'upsertEntryRowWire'
      | 'writeEntryWire'
      | 'resolveTenantId'
      | 'upsertEntryRow'
      | 'writeEntryDbOnly'
      | 'buildIndexFromDb'
      | 'writeIndexMirror'
      | 'loadVectorCandidateEntriesAt'
      | 'writeDeliveryEventOnHandle'
      | 'recordTokenUse'
      | 'tokensBySession'
    >();
    expect(Object.keys(testing)).toHaveLength(30);
  });
});

describe('hippo-memory/testing handle writers', () => {
  it('keep the arguments they took before a handle stamped its writes from the store clock', () => {
    expectTypeOf(testing.upsertEntryRow).parameters.toEqualTypeOf<[db: DatabaseSyncLike, entry: MemoryEntry]>();
    expectTypeOf(testing.upsertEntryRow).returns.toEqualTypeOf<void>();
    expectTypeOf(testing.writeEntryDbOnly).parameter(0).toEqualTypeOf<DatabaseSyncLike>();
    expectTypeOf(testing.writeEntryDbOnly).parameter(1).toEqualTypeOf<MemoryEntry>();
    expectTypeOf(testing.writeEntryDbOnly).returns.toEqualTypeOf<void>();
    expectTypeOf(testing.writeDeliveryEventOnHandle).parameter(0).toEqualTypeOf<DatabaseSyncLike>();
    expectTypeOf(testing.writeDeliveryEventOnHandle).parameter(1).toEqualTypeOf<DeliveryEventInput>();
    expectTypeOf(testing.writeDeliveryEventOnHandle).returns.toEqualTypeOf<number | null>();
  });

  it('stamp updated_at in the SQLite datetime format from the clock the handle is bound to', () => {
    const db = openHippoDb(makeRoot('testing-writers'));
    try {
      const first = createMemory('quokka island survey notes');
      const second = createMemory('numbat termite count notes');
      bindHandleClock(db, () => new Date('2031-03-04T05:06:07.890Z'));
      testing.upsertEntryRow(db, first);
      testing.writeEntryDbOnly(db, second, { actor: 'test' });
      const stamps = (): string[] =>
        // SAFETY: the SELECT names updated_at alone.
        (db.prepare('SELECT updated_at FROM memories ORDER BY content').all() as Array<{ updated_at: string }>).map(
          (r) => r.updated_at,
        );
      expect(stamps()).toEqual(['2031-03-04 05:06:07', '2031-03-04 05:06:07']);
      bindHandleClock(db, () => new Date('2031-03-04T05:06:08.100Z'));
      testing.upsertEntryRow(db, { ...first, strength: 0.5 });
      expect(stamps()).toEqual(['2031-03-04 05:06:07', '2031-03-04 05:06:08']);
    } finally {
      closeHippoDb(db);
    }
  });
});
