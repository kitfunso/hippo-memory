// hippo.db's GraphRebuild group: a rebuild's ops through the row writers in graph-writes.ts, one
// transaction a call.
import { type DatabaseSyncLike, SLEEP_DB_WAIT_MS } from '../../../db/index.js';
import { clock } from '../../../base/util/write-budget.js';
import { memoryIdOrNull, type MemoryId } from '../../../base/memory/memory-id.js';
import type {
  DesiredEntity,
  DesiredRelation,
  GraphOp,
  ApplyGraphOpsOptions,
  ApplyGraphOpsResult,
  GraphRebuild,
} from '../../../base/ports/store/graph.js';
import {
  deleteEntityRow,
  deleteRelationRow,
  entityIdBySource,
  insertEntityRow,
  insertRelationRow,
  objectInForce,
  relationPresent,
  runGraphRebuildTransaction,
  updateEntityRow,
} from './graph-writes.js';
import { type OnHandle, waitingOpener } from '../runtime/open.js';
import { bound } from '../runtime/bound.js';

function insertDesiredRelation(
  db: DatabaseSyncLike,
  tenantId: string,
  rel: DesiredRelation,
): boolean {
  const fromEntityId = entityIdBySource(db, tenantId, rel.from.entityType, rel.from.sourceObject);
  const toEntityId = entityIdBySource(db, tenantId, rel.to.entityType, rel.to.sourceObject);
  if (
    fromEntityId === undefined ||
    toEntityId === undefined ||
    !objectInForce(db, tenantId, rel.sourceObject)
  ) {
    return false;
  }
  if (relationPresent(db, { tenantId, fromEntityId, toEntityId, relType: rel.relType })) {
    return false;
  }
  insertRelationRow(db, tenantId, {
    fromEntityId,
    toEntityId,
    relType: rel.relType,
    memoryId: memoryIdOrNull(rel.memoryId),
    sourceObject: rel.sourceObject,
  });
  return true;
}

function withMemoryId(entity: DesiredEntity): DesiredEntity & { memoryId: MemoryId | null } {
  return { ...entity, memoryId: memoryIdOrNull(entity.memoryId) };
}

/** Applies one op; false when a writer since the diff made it stale, which the next run's diff
 * repairs. */
function applyGraphOp(db: DatabaseSyncLike, tenantId: string, op: GraphOp): boolean {
  switch (op.op) {
    case 'deleteEntity':
      deleteEntityRow(db, tenantId, op.id);
      return true;
    case 'deleteRelation':
      deleteRelationRow(db, tenantId, op.id);
      return true;
    case 'updateEntity':
      if (!objectInForce(db, tenantId, op.entity.sourceObject)) return false;
      return updateEntityRow(db, tenantId, op.id, withMemoryId(op.entity)) !== null;
    case 'insertEntity':
      // A mirrorless object closed since the load is never enqueued again, so a stale insert would
      // stay for good.
      if (
        !objectInForce(db, tenantId, op.entity.sourceObject) ||
        entityIdBySource(db, tenantId, op.entity.entityType, op.entity.sourceObject) !== undefined
      ) {
        return false;
      }
      insertEntityRow(db, tenantId, withMemoryId(op.entity));
      return true;
    case 'insertRelation':
      return insertDesiredRelation(db, tenantId, op.relation);
  }
}

function applyGraphOpsOn(
  db: DatabaseSyncLike,
  tenantId: string,
  ops: readonly GraphOp[],
  opts: ApplyGraphOpsOptions,
): ApplyGraphOpsResult {
  const begunAt = clock();
  let next = opts.from;
  let skipped = 0;
  while (next < ops.length) {
    if (!applyGraphOp(db, tenantId, ops[next])) skipped += 1;
    next += 1;
    if (clock() - begunAt >= opts.holdMs) break;
  }
  return { next, skipped };
}

/** Applies `ops` from `opts.from` in one rebuild transaction, stopping at the first op boundary
 * past `opts.holdMs`; returns where the next chunk starts and how many ops were skipped as
 * stale. */
function applyGraphOps(
  db: DatabaseSyncLike,
  tenantId: string,
  ops: readonly GraphOp[],
  opts: ApplyGraphOpsOptions,
): ApplyGraphOpsResult {
  return runGraphRebuildTransaction(db, tenantId, (tx) => applyGraphOpsOn(tx, tenantId, ops, opts));
}

// Sleep's wait, not a request's 250 ms: each chunk is a fresh BEGIN IMMEDIATE a hook's write could
// otherwise fail.
const openForChunk = waitingOpener(SLEEP_DB_WAIT_MS);

export function sqliteGraphRebuild(on: OnHandle): GraphRebuild {
  return bound<GraphRebuild>(on, { applyOps: applyGraphOps }, openForChunk);
}
