import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { flatSql } from '../../scripts/invariants/sql-text.mjs';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import { onStore, storesOfEveryKind } from '../_helpers/schema-stores.js';
import { duplicateHashStale, trigramIndex, vectorsFollowDelete } from '../_helpers/trigger-derived.js';
import { graphInsert, graphUpdate, queueGuard } from '../_helpers/trigger-graph.js';
import {
  enumGuard,
  graphReferencedGuard,
  noTenantMoveWhenReferenced,
  rawAppendOnly,
  supersedeTenant,
  tenantMatchInsert,
  tenantMatchUpdate,
} from '../_helpers/trigger-guards.js';
import { raisedBy, type TriggerModel } from '../_helpers/trigger-model.js';

type CatalogueRow = { key?: string; source: string };

// SAFETY: tests/invariants/catalogue.test.ts holds the catalogue to this shape.
const catalogue = JSON.parse(readFileSync(join(import.meta.dirname, 'catalogue.json'), 'utf8')) as CatalogueRow[];
const keys = catalogue.filter((row) => row.source === 'trigger').map((row) => row.key!);

const SEED = 1130;
const RUNS = 60;
const KINDS = ['raw', 'distilled', 'superseded', 'archived'];
const CONFLICT = ['open', 'resolved'];
const SNAPSHOT = ['active', 'superseded', 'cleared', 'done', 'session-ended'];
const LINKED = [
  'customer_notes',
  'decisions',
  'incidents',
  'policies',
  'predictions',
  'processes',
  'project_briefs',
  'skills',
];
const VERSIONED = ['customer_notes', 'decisions', 'policies', 'processes', 'project_briefs', 'skills'];

const MODELS = new Map<string, () => TriggerModel>([
  ['memories_duplicate_hash_stale', duplicateHashStale],
  ['memories_trigram_insert', () => trigramIndex('insert')],
  ['memories_trigram_update', () => trigramIndex('update')],
  ['memories_trigram_delete', () => trigramIndex('delete')],
  ['trg_memory_vectors_delete', vectorsFollowDelete],
  ['trg_memories_raw_append_only', rawAppendOnly],
  ['trg_memories_graph_referenced_guard', graphReferencedGuard],
  ['trg_entities_no_tenant_move_when_referenced', noTenantMoveWhenReferenced],
  ['trg_entities_consolidated_only_insert', () => graphInsert('entities')],
  ['trg_entities_consolidated_only_update', () => graphUpdate('entities')],
  ['trg_relations_consolidated_only_insert', () => graphInsert('relations')],
  ['trg_relations_consolidated_only_update', () => graphUpdate('relations')],
  ['trg_graph_queue_consolidated_only_insert', () => queueGuard('insert')],
  ['trg_graph_queue_consolidated_only_update', () => queueGuard('update')],
  ...(['insert', 'update'] as const).flatMap((op): [string, () => TriggerModel][] => [
    [
      `trg_memories_kind_check_${op}`,
      () => enumGuard({ table: 'memories', column: 'kind', other: 'content' }, KINDS, true, op),
    ],
    [
      `trg_memory_conflicts_status_check_${op}`,
      () => enumGuard({ table: 'memory_conflicts', column: 'status', other: 'reason' }, CONFLICT, false, op),
    ],
    [
      `trg_task_snapshots_status_check_${op}`,
      () => enumGuard({ table: 'task_snapshots', column: 'status', other: 'summary' }, SNAPSHOT, false, op),
    ],
  ]),
  ...LINKED.flatMap((table): [string, () => TriggerModel][] => [
    [`trg_${table}_tenant_match_insert`, () => tenantMatchInsert(table)],
    [`trg_${table}_tenant_match_update`, () => tenantMatchUpdate(table)],
  ]),
  ...VERSIONED.map((table): [string, () => TriggerModel] => [
    `trg_${table}_supersede_tenant_match_update`,
    () => supersedeTenant(table),
  ]),
]);

const stores = storesOfEveryKind('trigger-invariants');

function triggerSql(db: DatabaseSyncLike, name: string): string {
  // SAFETY: the SELECT names one TEXT column, sql.
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name) as
    | { sql: string }
    | undefined;
  if (row === undefined) throw new Error(`no trigger ${name} in this store`);
  return row.sql;
}

describe('every trigger refuses exactly the writes its rule names, on a fresh store and on a store migrated from v1', () => {
  it('has a model for every trigger the catalogue lists, and no model for a trigger it does not', () => {
    expect([...MODELS.keys()].sort()).toEqual(keys.map((key) => key.slice('trigger:'.length)).sort());
  });

  for (const key of keys) {
    it(key, async () => {
      const name = key.slice('trigger:'.length);
      const model = MODELS.get(name)!();
      for (const { kind, db } of stores()) {
        const sql = triggerSql(db, name);
        expect(flatSql(sql)).toBe(flatSql(triggerSql(stores()[0]!.db, name)));
        const tally = await onStore(kind, () => model.drive(db, raisedBy(sql), SEED, RUNS));
        expect(tally.allowed).toBeGreaterThan(0);
        if (model.guard) expect([...tally.raised].sort()).toEqual([...new Set(raisedBy(sql))].sort());
      }
    });
  }
});
