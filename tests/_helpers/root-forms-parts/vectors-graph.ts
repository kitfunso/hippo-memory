// Root-keyed vectors and graph forms tests call; production code goes through the port or the handle-first forms.

import type { MemoryEntry } from '../../../src/base/memory/entry.js';
import { getMeta } from '../../../src/db/index.js';
import {
  EMBEDDING_MODEL_META_KEY,
  openVectorStaging,
  replaceVectorsWithStaged,
  stageVectors,
  upsertVectors,
} from '../../../src/db/vector-store.js';
import * as graphQueueSql from '../../../src/store/sqlite/graph/graph-queue.js';
import { ENTITY_COLS, rowToEntity, type EntityRow } from '../../../src/store/sqlite/graph/graph-rows.js';
import { DEFAULT_LIST_LIMIT } from '../../../src/base/util/limits.js';
import type { Entity, EntityType } from '../../../src/base/ports/store/graph.js';
import { loadEveryTenantEntries } from './entries.js';
import { onHandle, sqliteStore } from '../test-session.js';
import { parseOptionalMemoryId } from '../../../src/base/memory/memory-id.js';

/** The tenant's newest entities, `entityType` only when named. */
export function loadEntities(
  hippoRoot: string,
  tenantId: string,
  opts: { entityType?: EntityType; limit?: number } = {},
): Entity[] {
  const type = opts.entityType === undefined ? [] : [opts.entityType];
  const sql =
    `SELECT ${ENTITY_COLS} FROM entities WHERE tenant_id = ?${type.length ? ' AND entity_type = ?' : ''} ` +
    `ORDER BY created_at DESC, id DESC LIMIT ?`;
  return onHandle(hippoRoot, (db) =>
    (db.prepare(sql).all(tenantId, ...type, opts.limit ?? DEFAULT_LIST_LIMIT) as EntityRow[]).map(rowToEntity),
  );
}

export function markPendingProcessedUpTo(hippoRoot: string, tenantId: string, maxId: number): number {
  return onHandle(hippoRoot, (db) => graphQueueSql.markPendingProcessedUpTo(db, tenantId, maxId));
}

export async function loadAllDirtySummaries(hippoRoot: string, limit?: number): Promise<MemoryEntry[]> {
  const dirty = await sqliteStore(hippoRoot).consolidation.dirtySummaries(limit ?? Number.MAX_SAFE_INTEGER);
  return dirty.summaries.map((s) => s.summary);
}

/** The summary's live children by created then id, read as a filter over every row so it checks the store's read. */
export async function loadChildrenOfSummary(
  hippoRoot: string,
  summaryId: string,
  tenantId: string,
): Promise<MemoryEntry[]> {
  return loadEveryTenantEntries(hippoRoot)
    .filter((e) => e.dagParentId === summaryId && e.tenantId === tenantId && e.kind !== 'archived' && !e.supersededBy)
    .sort((a, b) => a.created.localeCompare(b.created) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function saveEmbeddingIndex(hippoRoot: string, index: Record<string, number[]>, model?: string): void {
  return onHandle(hippoRoot, (db) => {
    openVectorStaging(db);
    stageVectors(db, Object.entries(index));
    replaceVectorsWithStaged(db, model ?? getMeta(db, EMBEDDING_MODEL_META_KEY, ''));
  });
}

export function saveStoredVectors(
  hippoRoot: string,
  rows: Iterable<readonly [string, readonly number[]]>,
  model: string,
): number {
  return onHandle(hippoRoot, (db) => upsertVectors(db, rows, model));
}

export function markGraphDirty(hippoRoot: string, tenantId: string, memoryId: string | null): void {
  onHandle(hippoRoot, (db) => graphQueueSql.markGraphDirty(db, tenantId, parseOptionalMemoryId(memoryId)));
}

export async function loadEntitiesByIds(
  hippoRoot: string,
  tenantId: string,
  ids: readonly number[],
): Promise<Entity[]> {
  return (await sqliteStore(hippoRoot).graphReads.graphRows(tenantId, { by: 'entity', ids })).entities;
}
