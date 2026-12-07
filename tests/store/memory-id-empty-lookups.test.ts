import { describe, expect, it } from 'vitest';
import { NotFoundError } from '../../src/base/errors/api-errors.js';
import type { DesiredGraph, GraphOp } from '../../src/base/ports/store/graph.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { diffGraph, type StoredGraph } from '../../src/store/rules/graph-delta.js';
import { sqliteGraphRebuild } from '../../src/store/sqlite/graph/graph-rebuild.js';
import { storeFilesOf } from '../_helpers/env-global-opens.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadEntities, loadRelations } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { sqliteStore } = sessionPerTest();
const EMPTY_IDS = ['', '   '];
const ACTOR = 'cli';

describe('Quarantine given an empty memory id', () => {
  it.each(EMPTY_IDS)('approve, reject and edit answer not_quarantined (%j)', async (id) => {
    const store = sqliteStore(makeRoot('quarantine-empty-id'));
    const edit = { content: 'edited', leadIn: null, tags: [], baseHalfLifeDays: 7 };
    await expect(store.quarantine.decideQuarantined('default', id, 'approve', ACTOR)).resolves.toEqual({
      outcome: 'not_quarantined',
    });
    await expect(store.quarantine.decideQuarantined('default', id, 'reject', ACTOR)).resolves.toEqual({
      outcome: 'not_quarantined',
    });
    await expect(store.quarantine.editQuarantined?.('default', id, edit, ACTOR)).resolves.toEqual({
      outcome: 'not_quarantined',
    });
  });
});

describe('archiveRaw given an empty memory id', () => {
  const archive = (id: string) => ({
    tenantId: 'default',
    actor: ACTOR,
    ownScope: null,
    role: 'admin' as const,
    id,
    reason: 'source deleted',
  });

  it.each(EMPTY_IDS)(
    'EntryWrites.archiveRaw and ConnectorWrites.archiveConnectorEntry answer not found (%j)',
    async (id) => {
      const store = sqliteStore(makeRoot('archive-empty-id'));
      await expect(store.entryWrites.archiveRaw(archive(id))).rejects.toBeInstanceOf(NotFoundError);
      await expect(
        store.connectorWrites.archiveConnectorEntry({ ...archive(id), event: { connector: 'slack', eventId: 'Ev1' } }),
      ).rejects.toBeInstanceOf(NotFoundError);
    },
  );
});

const DECISION = { type: 'decision', id: 1 } as const;

function desiredWith(memoryId: string | null): DesiredGraph {
  const from = { entityType: 'person', sourceObject: DECISION } as const;
  const to = { entityType: 'decision', sourceObject: DECISION } as const;
  return {
    entities: [
      { ...from, name: 'owner', memoryId },
      { ...to, name: 'decision', memoryId },
    ],
    relations: [{ from, to, relType: 'owns', memoryId, sourceObject: DECISION }],
  };
}

const objectRow = { memory_id: null, source_kind: 'distilled', source_object_type: 'decision', source_object_id: 1 };
const STORED: StoredGraph = {
  kinds: new Map(),
  entities: [
    { id: 1, entity_type: 'person', name: 'owner', ...objectRow },
    { id: 2, entity_type: 'decision', name: 'decision', ...objectRow },
  ],
  relations: [{ id: 1, from_entity_id: 1, to_entity_id: 2, rel_type: 'owns', ...objectRow }],
};

describe('diffGraph given an empty memory id', () => {
  it.each(EMPTY_IDS)('plans no op for rows anchored to their object alone, as a null id does (%j)', (id) => {
    expect(diffGraph(STORED, desiredWith(id))).toEqual([]);
    expect(diffGraph(STORED, desiredWith(null))).toEqual([]);
  });
});

function opsFor(memoryId: string | null): GraphOp[] {
  const desired = desiredWith(memoryId);
  return [
    ...desired.entities.map((entity): GraphOp => ({ op: 'insertEntity', entity })),
    ...desired.relations.map((relation): GraphOp => ({ op: 'insertRelation', relation })),
  ];
}

const provenance = (rows: readonly { memoryId: string | null; sourceKind: string }[]) =>
  rows.map(({ memoryId, sourceKind }) => ({ memoryId, sourceKind }));

async function applied(memoryId: string | null) {
  const root = makeRoot('apply-empty-id');
  const db = openHippoDb(root);
  try {
    db.prepare(`INSERT INTO decisions(tenant_id, decision_text, created_at) VALUES ('default', 'd', ?)`).run(
      '2026-01-01T00:00:00.000Z',
    );
    const graphRebuild = sqliteGraphRebuild((fn) => fn(db, storeFilesOf(root)));
    const result = await graphRebuild.applyOps('default', opsFor(memoryId), { from: 0, holdMs: Infinity });
    return {
      result,
      entities: provenance(loadEntities(root, 'default')),
      relations: provenance(loadRelations(root, 'default')),
    };
  } finally {
    closeHippoDb(db);
  }
}

describe('GraphRebuild.applyOps given an empty memory id', () => {
  it.each(EMPTY_IDS)('anchors the rows to their source object, as a null id does (%j)', async (id) => {
    const anchored = { memoryId: null, sourceKind: 'distilled' };
    const expected = { result: { next: 3, skipped: 0 }, entities: [anchored, anchored], relations: [anchored] };
    expect(await applied(id)).toEqual(expected);
    expect(await applied(null)).toEqual(expected);
  });
});
