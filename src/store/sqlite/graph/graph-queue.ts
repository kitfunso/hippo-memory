// The graph extraction queue: the consolidated memories that wait for a graph rebuild, and the
// watermark the sleep drain marks them by.
import type { DatabaseSyncLike } from '../../../db/index.js';
import { assertTenantId } from '../../../base/scope/tenant-id.js';
import { errorMessage, log, errorFields } from '../../../base/util/log.js';
import { type GraphQueueItem, type QueueRow, rowToQueueItem, QUEUE_COLS } from './graph-rows.js';
import { resolveConsolidatedSource } from './graph-writes.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { handleStamp } from '../runtime/handle-clock.js';
import type { MemoryId } from '../../../base/memory/memory-id.js';

/** Enqueue a consolidated memory for later graph extraction; rejects a raw / missing /
 * cross-tenant memory (the DB trigger is the backstop). */
function enqueueExtraction(
  db: DatabaseSyncLike,
  tenantId: string,
  memoryId: MemoryId,
): GraphQueueItem {
  assertTenantId('enqueueExtraction', tenantId);
  const now = handleStamp(db);
  // enqueue is memory-keyed (no source object), so a missing memory still throws (correct - you
  // cannot enqueue a forgotten mirror); memoryId is non-null here by construction.
  const { sourceKind } = resolveConsolidatedSource(db, {
    tenantId,
    memoryId,
    sourceObject: null,
    label: 'enqueueExtraction',
  });
  const result = cachedStatement(
    db,
    `
    INSERT INTO graph_extraction_queue(tenant_id, memory_id, kind, status, enqueued_at, processed_at)
    VALUES (?, ?, ?, 'pending', ?, NULL)
  `,
  ).run(tenantId, memoryId, sourceKind, now);
  const id = Number(result.lastInsertRowid ?? 0);
  const row = cachedStatement(
    db,
    `SELECT ${QUEUE_COLS} FROM graph_extraction_queue WHERE id = ?`,
  ).get(id) as QueueRow | undefined;
  if (!row) throw new Error('enqueueExtraction: failed to reload queue item');
  return rowToQueueItem(row);
}

/** Fail-soft producer hook: mark a tenant dirty for graph re-extraction by enqueuing its
 * consolidated mirror memory. NEVER throws: a failed dirty signal must not abort an object
 * write. Call POST-COMMIT from the graph-source save/close mutations; a null memoryId (forgotten
 * mirror) is a no-op. */
export function markGraphDirty(
  db: DatabaseSyncLike,
  tenantId: string,
  memoryId: MemoryId | null,
): void {
  if (!memoryId) return;
  try {
    enqueueExtraction(db, tenantId, memoryId);
  } catch (err) {
    // Logged (warn) so a SYSTEMATIC enqueue failure surfaces to operators, but swallowed so the
    // already-committed object write is never rolled back.
    log.warn(
      `markGraphDirty: enqueue failed for tenant=${tenantId} memory=${memoryId}: ${errorMessage(err)}`,
      errorFields(err),
    );
  }
}

/** Mark every pending item for a tenant with `id <= maxId` processed in one UPDATE
 * (status/processed_at only, so the source guard trigger is not involved). The watermark
 * excludes items enqueued after the drain snapshot. Returns the count marked. */
export function markPendingProcessedUpTo(
  db: DatabaseSyncLike,
  tenantId: string,
  maxId: number,
): number {
  assertTenantId('markPendingProcessedUpTo', tenantId);
  const now = handleStamp(db);
  const res = cachedStatement(
    db,
    `
    UPDATE graph_extraction_queue
    SET status = 'processed', processed_at = ?
    WHERE tenant_id = ? AND status = 'pending' AND id <= ?
  `,
  ).run(now, tenantId, maxId);
  return Number(res.changes ?? 0);
}

/** Dirty tenants awaiting graph re-extraction, each with the MAX pending queue id at read time
 * (a watermark); host-wide, as sleep is cross-tenant. The drain marks only items at or below it
 * processed, so items enqueued DURING the rebuild stay pending (no lost update). */
export function listPendingExtractionTenants(
  db: DatabaseSyncLike,
): { tenantId: string; maxPendingId: number }[] {
  const rows = cachedStatement(
    db,
    `
    SELECT tenant_id AS tenant_id, MAX(id) AS max_id
    FROM graph_extraction_queue
    WHERE status = 'pending'
    GROUP BY tenant_id
  `,
  ).all() as { tenant_id: string; max_id: number }[];
  return rows.map((r) => ({ tenantId: r.tenant_id, maxPendingId: Number(r.max_id) }));
}
