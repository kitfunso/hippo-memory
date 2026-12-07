// Deleting a memory removes the graph rows only it backs, and the cascade takes their edges, on every delete path; rows left all-null before stay hidden from scoped readers.
import { describe, it, expect, beforeEach } from 'vitest';
import { createMemory } from '../../src/entry/memory.js';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { insertEntityAt, insertRelationAt } from '../_helpers/graph-seed.js';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadConfig } from '../../src/host/config-file.js';
import { deleteEntry } from '../_helpers/root-forms.js';
import { savePolicy } from '../../src/entry/testing.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { buildGraphModel } from '../../src/domain/graph/view.js';
import { arr, both, forAll, int, pick } from '../_helpers/property.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';

const { writeEntry, sqliteStore, objectsAt } = sessionPerTest();

const T = 'default';

function memory(home: string, text: string, pinned = false): MemoryEntry {
  const m = createMemory(text, {
    baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
    tags: [],
    layer: Layer.Semantic,
    confidence: 'verified',
    source: 'test',
    tenantId: T,
    scope: null,
    pinned,
  });
  writeEntry(home, m, { actor: 'test' });
  return m;
}

type Row = { id: number; memory_id: string | null; source_object_id: number | null };

function table(home: string, name: 'entities' | 'relations'): Map<number, Row> {
  const db = openHippoDb(home);
  try {
    // SAFETY: the SELECT list matches Row field for field.
    const rows = db.prepare(`SELECT id, memory_id, source_object_id FROM ${name}`).all() as Row[];
    return new Map(rows.map((r) => [r.id, r]));
  } finally {
    closeHippoDb(db);
  }
}

const onDb = <R>(home: string, fn: (db: ReturnType<typeof openHippoDb>) => R): R => {
  const db = openHippoDb(home);
  try {
    return fn(db);
  } finally {
    closeHippoDb(db);
  }
};

describe('deleting a memory deletes the graph rows only it backs', () => {
  let home: string;
  beforeEach(() => {
    home = makeRoot('graph-forget-cleanup');
  });

  it('a forget leaves exactly the rows a kept memory or an object backs, and the edges between them', async () => {
    const policy = await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, T, {
      policyName: 'PropertyPolicy',
      policyText: 'kept by its object',
    });
    const ref = { type: 'policy', id: policy.id } as const;
    const backing = both(int(0, 2), pick([false, true]));
    const graphs = both(
      arr(backing, 1, 4),
      both(arr(both(both(int(0, 3), int(0, 3)), backing), 0, 5), arr(int(0, 2), 0, 3)),
    );
    let run = 0;
    await forAll(0x1281, 15, graphs, async ([entitySpecs, [relationSpecs, forgotten]]) => {
      run++;
      const memories = [0, 1, 2].map((i) => memory(home, `graph property ${run} memory ${i}`));
      const gone = new Set(forgotten);
      const kept = ([memoryAt, hasObject]: readonly [number, boolean]) => hasObject || !gone.has(memoryAt);
      const entities = entitySpecs.map((spec, i) => {
        const opts = {
          entityType: 'system' as const,
          name: `p${run}-e${i}`,
          memoryId: parseMemoryId(memories[spec[0]]!.id),
        };
        return insertEntityAt(home, T, spec[1] ? { ...opts, sourceObject: ref } : opts).id;
      });
      const pairs = new Set<string>();
      const relations = relationSpecs.flatMap(([[from, to], spec]) => {
        const [a, b] = [from % entities.length, to % entities.length];
        if (a === b || pairs.has(`${a}-${b}`)) return [];
        pairs.add(`${a}-${b}`);
        const opts = {
          fromEntityId: entities[a]!,
          toEntityId: entities[b]!,
          relType: 'references' as const,
          memoryId: parseMemoryId(memories[spec[0]]!.id),
        };
        const id = insertRelationAt(home, T, spec[1] ? { ...opts, sourceObject: ref } : opts).id;
        return [{ id, ends: [a, b], spec }];
      });
      for (const at of gone) deleteEntry(home, memories[at]!.id);
      const keptEntities = entities.filter((_, i) => kept(entitySpecs[i]!));
      const keptRelations = relations
        .filter(({ ends, spec }) => kept(spec) && ends.every((end) => kept(entitySpecs[end]!)))
        .map(({ id }) => id);
      const left = (name: 'entities' | 'relations', ids: readonly number[]) => {
        const rows = table(home, name);
        return ids.filter((id) => rows.has(id));
      };
      expect({
        entities: left('entities', entities),
        relations: left(
          'relations',
          relations.map(({ id }) => id),
        ),
      }).toEqual({
        entities: keptEntities,
        relations: keptRelations,
      });
    });
  });

  it('T3 rows left all-null before the fix stay hidden from scoped readers', async () => {
    const t = memory(home, 'graph orphan memory T');
    const kept = insertEntityAt(home, T, { entityType: 'system', name: 'KEPT', memoryId: parseMemoryId(t.id) }).id;
    const orphan = insertEntityAt(home, T, { entityType: 'system', name: 'ORPHAN', memoryId: parseMemoryId(t.id) }).id;
    const edge = insertRelationAt(home, T, {
      fromEntityId: orphan,
      toEntityId: kept,
      relType: 'references',
      memoryId: parseMemoryId(t.id),
    }).id;
    const policy = await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, T, {
      policyName: 'AnchoredPolicy',
      policyText: 'kept by its object',
    });
    insertEntityAt(home, T, {
      entityType: 'policy',
      name: 'ANCHORED',
      memoryId: null,
      sourceObject: { type: 'policy', id: policy.id },
    });
    onDb(home, (db) => {
      db.prepare('UPDATE entities SET memory_id = NULL WHERE id = ?').run(orphan);
      db.prepare('UPDATE relations SET memory_id = NULL WHERE id = ?').run(edge);
    });
    const names = (m: { nodes: { name: string }[] }): string[] => m.nodes.map((n) => n.name).sort();
    const reads = sqliteStore(home).graphReads;
    for (const reader of [{ role: 'member', owner: 'alice' }, { role: 'admin' }] as const) {
      const view = await buildGraphModel(reads, T, { reader });
      expect(names(view)).toEqual(['ANCHORED', 'KEPT']);
      expect(view.edges).toHaveLength(0);
    }
    const open = await buildGraphModel(reads, T, {});
    expect(names(open)).toEqual(['ANCHORED', 'KEPT', 'ORPHAN']);
    expect(open.edges).toHaveLength(1);
    expect(await buildGraphModel(reads, T, { entity: 'ORPHAN', reader: { role: 'member', owner: 'alice' } })).toEqual({
      nodes: [],
      edges: [],
      truncated: false,
    });
  });
});
