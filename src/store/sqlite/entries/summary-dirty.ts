// Leaf module for what a row's removal or change does to its summary tree, so entry-writes.ts and
// raw-archive.ts can share it without importing each other.
import { appendAuditEvents } from '../audit/audit.js';
import { reportAuditWriteFailure } from '../../../base/records/audit-report.js';
import type { DatabaseSyncLike } from '../../../db/index.js';
import { DAG_LEVEL } from '../../../base/memory/entry.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { summaryDirtyAudit, type SummaryDirtyOptions } from '../../rules/audit-rows.js';
import { markMirrorsDue } from '../folder-files/due-mirrors.js';
import { handleSqlStamp } from '../runtime/handle-clock.js';

/** (tenant, id) pairs as one id list a tenant. */
export function idsByTenant(
  pairs: ReadonlyArray<readonly [string, string]>,
): Map<string, string[]> {
  const grouped = new Map<string, string[]>();
  for (const [tenantId, id] of pairs) {
    const ids = grouped.get(tenantId);
    if (ids) ids.push(id);
    else grouped.set(tenantId, [id]);
  }
  return grouped;
}

/** Frees every row under a deleted row, in the delete's own transaction. One column, so no write
 * made meanwhile is undone and no forgotten sibling comes back. */
export function unlinkChildrenInTx(
  db: DatabaseSyncLike,
  tenantId: string,
  parentIds: readonly string[],
): void {
  if (parentIds.length === 0) return;
  // SAFETY: RETURNING id names one TEXT column.
  const freed = cachedStatement(
    db,
    `UPDATE memories SET dag_parent_id = NULL, updated_at = ?
     WHERE tenant_id = ? AND dag_parent_id IN (SELECT value FROM json_each(?)) RETURNING id`,
  ).all(handleSqlStamp(db), tenantId, JSON.stringify(parentIds)) as Array<{ id: string }>;
  markMirrorsDue(
    db,
    freed.map((row) => row.id),
  );
}

const SNAPSHOT_PARENT = `CASE WHEN json_valid(entry_json) THEN json_extract(entry_json, '$.dag_parent_id') END`;

/** The same for dormant snapshots, so a restore cannot bring back a link to a row that is gone.
 * It reads every snapshot of the tenant, so only a delete that can have been a parent calls it. */
export function unlinkDormantChildrenInTx(
  db: DatabaseSyncLike,
  tenantId: string,
  parentIds: readonly string[],
): void {
  if (parentIds.length === 0) return;
  cachedStatement(
    db,
    `UPDATE dormant_memories SET entry_json = json_set(entry_json, '$.dag_parent_id', NULL)
     WHERE tenant_id = ? AND ${SNAPSHOT_PARENT} IN (SELECT value FROM json_each(?))`,
  ).run(tenantId, JSON.stringify(parentIds));
}

const MARK_DIRTY_WHERE = `tenant_id = ?
       AND dag_level IN (${DAG_LEVEL.topic}, ${DAG_LEVEL.entity})
       AND summary_dirty = 0
       AND kind != 'archived'`;

/** Runs in the caller's transaction so the mark commits or rolls back with the child change;
 * only a 0 to 1 flip is audited. */
export function markSummaryDirtyInTx(
  db: DatabaseSyncLike,
  { summaryId, tenantId, actor }: SummaryDirtyOptions,
): void {
  const result = cachedStatement(
    db,
    `
    UPDATE memories
       SET summary_dirty = 1
     WHERE id = ?
       AND ${MARK_DIRTY_WHERE}
    RETURNING dag_level
  `,
  ).get(summaryId, tenantId) as { dag_level: number } | undefined;
  if (!result) return;
  try {
    appendAuditEvents(db, [summaryDirtyAudit({ summaryId, tenantId, actor }, result.dag_level)]);
  } catch (error) {
    // The mark has already succeeded; a broken audit table must not undo it.
    reportAuditWriteFailure('summary_marked_dirty', error, summaryId);
  }
}

/** markSummaryDirtyInTx's flip for many summaries of one tenant in one statement, with no audit
 * rows: the caller writes them in its own order. Returns the dag_level of each summary that
 * flipped. */
export function markSummariesDirtyInTx(
  db: DatabaseSyncLike,
  summaryIds: readonly string[],
  tenantId: string,
): Map<string, number> {
  if (summaryIds.length === 0) return new Map();
  const flipped = cachedStatement(
    db,
    `
    UPDATE memories
       SET summary_dirty = 1
     WHERE id IN (SELECT value FROM json_each(?))
       AND ${MARK_DIRTY_WHERE}
    RETURNING id, dag_level
  `,
  ).all(JSON.stringify(summaryIds), tenantId) as Array<{ id: string; dag_level: number }>;
  return new Map(flipped.map((row) => [row.id, row.dag_level]));
}
