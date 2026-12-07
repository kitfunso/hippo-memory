/** The types an integrator sees from `hippo-memory/store-kit` (src/entry/store-kit.ts), the contract for a second store. */

import { typeOnly } from './_type-only.js';
import { describe, it, expect, expectTypeOf } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import {
  RejectedValueError,
  assembleDeliveryEvidence,
  attributeOutcome,
  entryAfterOutcome,
  hasGroup,
  OPTIONAL_GROUPS,
  readDeliveryEvidence,
  requireGroup,
  sqliteStore,
  type Attribution,
  type BetterSqliteReadHandle,
  type DeliveryCandidateRecord,
  type DeliveryEventRecord,
  type DeliveryEvidence,
  type DeliveryEvidenceOptions,
  type HippoStore,
  type SessionLink,
  type Label,
  type LedgerReadHandle,
  type MemoryEntry,
  type OutcomeEvidence,
  type OptionalGroup,
  type StoreGroup,
  type StoreGroups,
  type SupersedeWrite,
} from '../../src/entry/store-kit.js';
import type { DecayOptions } from '../../src/entry/memory.js';
import type { StoreRules } from '../../src/base/ports/infra.js';
type OutcomeRules = { lossAversionRatio?: number; now?: Date };

declare const store: HippoStore;
declare const nodeHandle: DatabaseSync;

describe('hippo-memory/store-kit entry types', () => {
  it('sqliteStore takes a root path and the ratio its root read, and returns a store with every group', () => {
    expectTypeOf(sqliteStore).parameters.toEqualTypeOf<[hippoRoot: string, rules?: StoreRules]>();
    expectTypeOf(sqliteStore).returns.toEqualTypeOf<HippoStore & StoreGroups>();
    // @ts-expect-error the root is a path string
    typeOnly(() => sqliteStore({ hippoRoot: '/tmp/root' }));
  });

  it('hasGroup narrows an optional group; hasGroup and requireGroup take the store first and a group name second', () => {
    typeOnly(() => {
      if (hasGroup(store, 'lastRecall')) expectTypeOf(store.lastRecall).toEqualTypeOf<StoreGroups['lastRecall']>();
      expectTypeOf(hasGroup(store, 'base')).toEqualTypeOf<boolean>();
      expectTypeOf(hasGroup(store, 'sessions' satisfies StoreGroup)).toEqualTypeOf<boolean>();
    });
    expectTypeOf(requireGroup<'lastRecall'>).returns.toEqualTypeOf<StoreGroups['lastRecall']>();
    // @ts-expect-error the group comes after the store
    typeOnly(() => hasGroup('base', store));
    // @ts-expect-error 'base' is always present, so it is not an optional group
    typeOnly(() => requireGroup(store, 'base'));
  });

  it('the optional groups are a closed set of names that OPTIONAL_GROUPS lists once each, and no localFiles group is left', () => {
    expectTypeOf<OptionalGroup>().toEqualTypeOf<
      | 'readiness'
      | 'lastRecall'
      | 'ledger'
      | 'embeddingIndex'
      | 'promotion'
      | 'folderFiles'
      | 'sharing'
      | 'consolidation'
      | 'learning'
      | 'graphRebuild'
      | 'lessonWrites'
      | 'auditMaintenance'
      | 'dormant'
      | 'captures'
      | 'compactionHooks'
      | 'compactions'
      | 'failureLog'
      | 'projectTags'
      | 'diagnostics'
      | 'agentImport'
      | 'connectorWrites'
      | 'connectorEvents'
      | 'heldWrites'
      | 'quarantine'
      | 'objects'
      | 'cards'
      | 'conflicts'
      | 'rejections'
      | 'vectors'
      | 'vectorWrites'
      | 'dagReads'
      | 'graphReads'
      | 'sessions'
      | 'goals'
      | 'reports'
    >();
    expectTypeOf<(typeof OPTIONAL_GROUPS)[number]>().toEqualTypeOf<OptionalGroup>();
    expect(new Set(OPTIONAL_GROUPS).size).toBe(OPTIONAL_GROUPS.length);
    expectTypeOf<'localFiles' extends StoreGroup ? true : false>().toEqualTypeOf<false>();
    // @ts-expect-error hippo.db's folder work is the optional groups above, not one localFiles group
    typeOnly(() => hasGroup(store, 'localFiles'));
  });

  it('SupersedeWrite names the row being replaced and its successor', () => {
    expectTypeOf<SupersedeWrite['oldId']>().toEqualTypeOf<string>();
    expectTypeOf<SupersedeWrite['successor']>().toEqualTypeOf<MemoryEntry>();
    // @ts-expect-error a supersede needs both the old id and the successor
    typeOnly((): SupersedeWrite => ({ oldId: 'm_1' }));
    expect(sqliteStore).toBeTypeOf('function');
  });

  it('entryAfterOutcome takes the entry, a boolean and the root ratio and clock, and returns an entry', () => {
    expectTypeOf(entryAfterOutcome).parameters.toEqualTypeOf<[MemoryEntry, boolean, OutcomeRules?]>();
    // The ratio stays the type the root's DecayOptions gives it.
    expectTypeOf<OutcomeRules['lossAversionRatio']>().toEqualTypeOf<DecayOptions['lossAversionRatio']>();
    expectTypeOf(entryAfterOutcome).returns.toEqualTypeOf<MemoryEntry>();
    expectTypeOf<InstanceType<typeof RejectedValueError>>().toMatchTypeOf<Error>();
  });

  it('a node:sqlite DatabaseSync is a LedgerReadHandle, a better-sqlite3 Database is a BetterSqliteReadHandle, and a handle that cannot say whether it is in a transaction is neither', () => {
    expectTypeOf<DatabaseSync>().toMatchTypeOf<LedgerReadHandle>();
    type BetterSqliteLike = {
      prepare(sql: string): { all(...params: unknown[]): unknown[] };
      exec(sql: string): BetterSqliteLike;
      readonly inTransaction: boolean;
    };
    expectTypeOf<BetterSqliteLike>().toMatchTypeOf<BetterSqliteReadHandle>();
    expectTypeOf<LedgerReadHandle['isTransaction']>().toEqualTypeOf<boolean>();
    expectTypeOf<BetterSqliteReadHandle['inTransaction']>().toEqualTypeOf<boolean>();
    interface ExtendedHandle extends LedgerReadHandle {
      readonly label: string;
    }
    expectTypeOf<ExtendedHandle>().toMatchTypeOf<LedgerReadHandle>();
    expectTypeOf(readDeliveryEvidence).parameters.toEqualTypeOf<
      [handle: LedgerReadHandle | BetterSqliteReadHandle, tenantId: string, sessionId: string]
    >();
    expectTypeOf(readDeliveryEvidence).returns.toEqualTypeOf<DeliveryEvidence>();
    const betterHandle = { prepare: () => ({ all: () => [] }), exec: () => undefined, inTransaction: false };
    typeOnly(() => readDeliveryEvidence(nodeHandle, 'default', 's1'));
    typeOnly(() => readDeliveryEvidence(betterHandle, 'default', 's1'));
    const silent = { prepare: () => ({ all: () => [] }), exec: () => undefined };
    // @ts-expect-error the handle must report isTransaction or inTransaction, since an unreported one skips the read snapshot
    typeOnly(() => readDeliveryEvidence(silent, 'default', 's1'));
  });

  it('a ledger group without emittedBlocks and recordEvidence is still a store ledger', () => {
    expectTypeOf<Omit<StoreGroups['ledger'], 'emittedBlocks' | 'recordEvidence'>>().toMatchTypeOf<
      StoreGroups['ledger']
    >();
    typeOnly((): StoreGroups['ledger'] => ({
      recordTurn: async () => {},
      lastSent: async () => null,
      pilotArm: async () => 'hippo',
      replaceRereads: async () => 0,
    }));
  });

  it('ledger.lastSent gives what the session last sent or null, so a caller reads its hash after a null check', () => {
    typeOnly(async () => {
      const last = await sqliteStore('/tmp/root').ledger.lastSent('default', 's1', 'hook');
      if (last !== null) expectTypeOf(last.hash).toEqualTypeOf<string>();
    });
  });

  it('attributeOutcome takes the outcome, the delivery evidence and an optional label, and assembleDeliveryEvidence builds that evidence from rows', () => {
    expectTypeOf(attributeOutcome).parameters.toEqualTypeOf<[OutcomeEvidence, DeliveryEvidence, Label?]>();
    expectTypeOf(attributeOutcome).returns.toEqualTypeOf<Attribution>();
    expectTypeOf(assembleDeliveryEvidence).parameter(0).toEqualTypeOf<{ tenantId: string; sessionId: string }>();
    expectTypeOf(assembleDeliveryEvidence).parameter(1).toEqualTypeOf<readonly DeliveryEventRecord[]>();
    expectTypeOf(assembleDeliveryEvidence).parameter(2).toEqualTypeOf<readonly DeliveryCandidateRecord[]>();
    expectTypeOf(assembleDeliveryEvidence).parameter(3).toEqualTypeOf<DeliveryEvidenceOptions | undefined>();
    expectTypeOf<DeliveryEvidenceOptions>().toEqualTypeOf<{
      confirms?: readonly number[];
      links?: readonly SessionLink[];
    }>();
    expectTypeOf(assembleDeliveryEvidence).returns.toEqualTypeOf<DeliveryEvidence>();
    // @ts-expect-error confirms and links are named in an options object, not passed by position
    typeOnly(() => assembleDeliveryEvidence({ tenantId: 'default', sessionId: 's1' }, [], [], [1]));
    expectTypeOf<DeliveryEvidence['tenantId']>().toEqualTypeOf<string>();
    expectTypeOf<OutcomeEvidence['tenantId']>().toEqualTypeOf<string>();
    expectTypeOf<'other-tenant'>().toMatchTypeOf<Attribution['reason']>();
    expectTypeOf<'no-delivery-evidence'>().toMatchTypeOf<Attribution['reason']>();
    expectTypeOf<'delivered-after-outcome'>().toMatchTypeOf<Attribution['reason']>();
  });
});
