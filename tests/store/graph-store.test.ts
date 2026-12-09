/**
 * E3.3 graph-on-consolidated guard - store-layer tests.
 * Docs: docs/plans/2026-06-01-e3-graph-guard.md
 *
 * The graph must NEVER index the raw layer. These tests pin the DB-level guard
 * (CHECK + BEFORE INSERT/UPDATE triggers) as the unbypassable invariant, plus the
 * src/graph.ts helper API.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { createMemory } from '../../src/entry/memory.js';
import { Layer } from '../../src/base/memory/entry.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { openHippoDb, closeHippoDb, withWriteScope } from '../../src/db/index.js';
import { insertEntityAt, insertRelationAt } from '../_helpers/graph-seed.js';
import { insertEntityRow, insertRelationRow, updateEntityRow } from '../../src/store/sqlite/graph/graph-writes.js';
import { MAX_ENTITY_NAME_LEN } from '../../src/base/records/entity-name.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadExtractionQueue } from '../_helpers/graph-queue.js';
import { markPendingProcessedUpTo, markGraphDirty, loadEntitiesByIds, loadEntities } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import type { EntityType } from '../../src/base/ports/store/graph.js';
import { GRAPH_ENTITY_TYPES } from '../../src/store/sqlite/graph/graph-rows.js';
import { outcomeOf } from '../_helpers/store-conformance.js';

const { writeEntry } = sessionPerTest();

/** Write a memory and force its kind (default writes are 'distilled'). Setting kind
 *  to 'raw' is allowed (the append-only trigger is BEFORE DELETE, not UPDATE). */
function addMemory(home: string, tenant: string, kind: 'distilled' | 'superseded' | 'raw'): string {
  const mem = createMemory('graph source memory for guard tests', {
    baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
    tags: [],
    layer: Layer.Semantic,
    confidence: 'verified',
    source: 'test',
    tenantId: tenant,
  });
  writeEntry(home, mem, { actor: 'test' });
  if (kind !== 'distilled') {
    const db = openHippoDb(home);
    try {
      db.prepare(`UPDATE memories SET kind = ? WHERE id = ?`).run(kind, mem.id);
    } finally {
      closeHippoDb(db);
    }
  }
  return mem.id;
}
function countRows(home: string, table: string): number {
  const db = openHippoDb(home);
  try {
    // SAFETY: query selects a single aliased "c" column, so the result row always has that field.
    return (db.prepare(`SELECT COUNT(*) as c FROM ${table}`).get() as { c: number }).c;
  } finally {
    closeHippoDb(db);
  }
}

// SAFETY: names outside the union, as a caller outside TypeScript can send them, to prove the runtime check.
const entityTypeNamed = (name: string): EntityType => name as EntityType;

describe('graph store (graph-on-consolidated guard)', () => {
  let home: string;
  beforeEach(() => {
    home = makeRoot('graph');
  });

  it('insertEntity from a distilled / superseded memory sets source_kind; insertRelation links them', async () => {
    const md = addMemory(home, 'default', 'distilled');
    const ms = addMemory(home, 'default', 'superseded');
    const a = insertEntityAt(home, 'default', { entityType: 'customer', name: 'Acme', memoryId: parseMemoryId(md) });
    const b = insertEntityAt(home, 'default', { entityType: 'person', name: 'Jordan', memoryId: parseMemoryId(ms) });
    expect(a.sourceKind).toBe('distilled');
    expect(b.sourceKind).toBe('superseded');
    const rel = insertRelationAt(home, 'default', {
      fromEntityId: a.id,
      toEntityId: b.id,
      relType: 'owns',
      memoryId: parseMemoryId(md),
    });
    expect(rel.relType).toBe('owns');
    expect(rel.sourceKind).toBe('distilled');
    expect((await loadEntitiesByIds(home, 'default', [a.id]))[0]!.name).toBe('Acme');
  });

  it("every graph writer runs on the caller's handle, so a rolled-back transaction keeps none of its writes", async () => {
    const writers = Object.keys(await import('../../src/store/sqlite/graph/graph-writes.js'));
    for (const rootForm of ['insertEntity', 'updateEntity', 'insertRelation']) expect(writers).not.toContain(rootForm);
    const md = addMemory(home, 'default', 'distilled');
    const kept = insertEntityAt(home, 'default', { entityType: 'system', name: 'kept', memoryId: parseMemoryId(md) });
    const txDb = openHippoDb(home);
    try {
      expect(() =>
        withWriteScope(txDb, 'graph_rollback_test', () => {
          const added = insertEntityRow(txDb, 'default', {
            entityType: 'system',
            name: 'added',
            memoryId: parseMemoryId(md),
          });
          insertRelationRow(txDb, 'default', {
            fromEntityId: kept.id,
            toEntityId: added.id,
            relType: 'depends-on',
            memoryId: parseMemoryId(md),
          });
          updateEntityRow(txDb, 'default', kept.id, { name: 'renamed', memoryId: parseMemoryId(md) });
          throw new Error('rollback');
        }),
      ).toThrow('rollback');
    } finally {
      closeHippoDb(txDb);
    }
    expect(loadEntities(home, 'default', { limit: 10 }).map((e) => e.name)).toEqual(['kept']);
    expect(countRows(home, 'relations')).toBe(0);
  });

  it('cross-tenant entity->memory rejected (helper + raw SQL trigger)', () => {
    const mb = addMemory(home, 'tenant-b', 'distilled');
    expect(() =>
      insertEntityAt(home, 'tenant-a', { entityType: 'customer', name: 'x', memoryId: parseMemoryId(mb) }),
    ).toThrow(/another tenant/);
    const db = openHippoDb(home);
    try {
      expect(() => {
        db.prepare(`INSERT INTO entities(tenant_id, entity_type, name, memory_id, source_kind, created_at)
          VALUES ('tenant-a', 'customer', 'x', ?, 'distilled', ?)`).run(mb, new Date().toISOString());
      }).toThrow(/tenant_id must match memories\.tenant_id/);
    } finally {
      closeHippoDb(db);
    }
  });

  it('helper rejects bad entityType/relType and over-cap name before touching the DB', () => {
    const md = addMemory(home, 'default', 'distilled');
    // @ts-expect-error runtime validation
    expect(() => insertEntityAt(home, 'default', { entityType: 'alien', name: 'x', memoryId: md })).toThrow(
      /entityType must be one of/,
    );
    expect(() =>
      insertEntityAt(home, 'default', { entityType: 'system', name: '  ', memoryId: parseMemoryId(md) }),
    ).toThrow(/name is required/);
    expect(() =>
      insertEntityAt(home, 'default', {
        entityType: 'system',
        name: 'z'.repeat(MAX_ENTITY_NAME_LEN + 1),
        memoryId: parseMemoryId(md),
      }),
    ).toThrow(/name exceeds/);
  });

  it('markGraphDirty: distilled enqueues; raw is not enqueued; queue kind-mismatch UPDATE ABORTs; markProcessed', () => {
    const md = addMemory(home, 'default', 'distilled');
    const raw = addMemory(home, 'default', 'raw');
    markGraphDirty(home, 'default', md);
    const [q] = loadExtractionQueue(home, 'default');
    expect(q!.status).toBe('pending');
    expect(q!.kind).toBe('distilled');
    markGraphDirty(home, 'default', raw);
    expect(loadExtractionQueue(home, 'default').map((item) => item.memoryId)).toEqual([md]);
    // queue UPDATE that re-points to raw / fakes kind ABORTs
    const db = openHippoDb(home);
    try {
      expect(() => db.prepare(`UPDATE graph_extraction_queue SET memory_id = ? WHERE id = ?`).run(raw, q!.id)).toThrow(
        /kind must equal the referenced memory kind/,
      );
      expect(() =>
        db
          .prepare(
            `INSERT INTO graph_extraction_queue(tenant_id, memory_id, kind, status, enqueued_at) VALUES ('default', ?, 'distilled', 'pending', ?)`,
          )
          .run(raw, new Date().toISOString()),
      ).toThrow(/kind must equal the referenced memory kind/);
    } finally {
      closeHippoDb(db);
    }
    // status-only update (markProcessed) is allowed (guard fires only on memory_id/kind/tenant change)
    expect(markPendingProcessedUpTo(home, 'default', q!.id)).toBe(1);
    const [done] = loadExtractionQueue(home, 'default', { status: 'processed' });
    expect(done!.status).toBe('processed');
    expect(done!.processedAt).not.toBeNull();
    expect(markPendingProcessedUpTo(home, 'default', q!.id)).toBe(0);
    expect(loadExtractionQueue(home, 'default', { status: 'pending' }).length).toBe(0);
    expect(loadExtractionQueue(home, 'default', { status: 'processed' }).length).toBe(1);
  });

  it('type:assert:src/store/sqlite/graph/graph-writes.ts:assertEntityType', async () => {
    const memoryId = parseMemoryId(addMemory(home, 'default', 'distilled'));
    const known = new Set<string>(GRAPH_ENTITY_TYPES);
    const near = [...known].flatMap((type) => [type.toUpperCase(), `${type} `, `${type}s`]);
    const types = [...known, ...near, '', 'alien', 'memory', '__proto__', 'constructor', 'toString'];
    const refused: boolean[] = [];
    for (const [i, name] of types.entries()) {
      const entityType = entityTypeNamed(name);
      const outcome = await outcomeOf(async () =>
        insertEntityAt(home, 'default', { entityType, name: `e${i}`, memoryId }),
      );
      refused.push('error' in outcome && outcome.error.includes('insertEntity: entityType must be one of'));
    }
    expect(refused).toEqual(types.map((name) => !known.has(name)));
    expect(countRows(home, 'entities')).toBe(known.size);
  });

  it('type:assert:src/store/sqlite/graph/graph-writes.ts:assertEndpointsInTenant', async () => {
    const ma = parseMemoryId(addMemory(home, 'tenant-a', 'distilled'));
    const mb = parseMemoryId(addMemory(home, 'tenant-b', 'distilled'));
    const a1 = insertEntityAt(home, 'tenant-a', { entityType: 'system', name: 'a1', memoryId: ma }).id;
    const a2 = insertEntityAt(home, 'tenant-a', { entityType: 'system', name: 'a2', memoryId: ma }).id;
    const b = insertEntityAt(home, 'tenant-b', { entityType: 'system', name: 'b', memoryId: mb }).id;
    const missing = b + 1000;
    const why = (role: string, id: number): string | undefined => {
      if (id === b) return `${role}_entity ${id} belongs to another tenant (no cross-tenant edges)`;
      return id === missing ? `${role}_entity ${id} not found` : undefined;
    };
    const answers: string[] = [];
    const expected: string[] = [];
    for (const fromEntityId of [a1, b, missing]) {
      for (const toEntityId of [a2, b, missing]) {
        const outcome = await outcomeOf(async () =>
          insertRelationAt(home, 'tenant-a', { fromEntityId, toEntityId, relType: 'depends-on', memoryId: ma }),
        );
        answers.push('error' in outcome ? outcome.error : 'inserted');
        const reason = why('from', fromEntityId) ?? why('to', toEntityId);
        expected.push(reason === undefined ? 'inserted' : `Error: insertRelation: ${reason}`);
      }
    }
    expect(answers).toEqual(expected);
    expect(countRows(home, 'relations')).toBe(1);
  });
});
