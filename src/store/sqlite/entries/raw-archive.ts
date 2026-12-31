import { DEFAULT_TENANT_ID } from '../../../base/util/tenant.js';
import { memoryNotFoundText, NotFoundError } from '../../../base/errors/api-errors.js';
import { rawRemovalRefusal } from '../../../base/errors/raw-append-only.js';
import type { DatabaseSyncLike } from '../../../db/index.js';
import { isFtsAvailable, isSqliteBusy, withWriteScope } from '../../../db/index.js';
import { appendAuditEvents } from '../audit/audit.js';
import { reportAuditWriteFailure } from '../../../base/records/audit-report.js';
import { idsByTenant, markSummaryDirtyInTx, unlinkChildrenInTx } from './summary-dirty.js';
import { CLI_ACTOR } from '../../../base/scope/actor.js';
import { removeDerivedRows, type RowRemoval } from './merge-sources.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { handleStamp } from '../runtime/handle-clock.js';
import type { StoreFiles } from '../runtime/open.js';
import { removeEntryMirrors } from '../folder-files/mirrors.js';
import { errorFields, errorMessage, log } from '../../../base/util/log.js';
import type { MemoryId } from '../../../base/memory/memory-id.js';
import type { MemoryEntry } from '../../../base/memory/entry.js';
import { staysForReview } from '../../../base/memory/keep-rules.js';
import {
  normalizeValueForRejection,
  rejectionDigest,
} from '../../../base/records/rejection-digest.js';
import { isPersonalScope } from '../../../base/scope/recall-scope.js';
import { insertRejectedValue } from '../review/rejection.js';

export interface ArchiveOptions extends RowRemoval {
  reason: string;
  who: string;
  /** Hook run inside the archive SAVEPOINT after the audit row and before RELEASE (the Slack
   * deletion connector marks the event seen atomically); throwing rolls back the whole archive,
   * audit row included. */
  afterArchive?: (db: DatabaseSyncLike, archivedMemoryId: string) => void;
}

/** The `memories` columns an archive reads. */
interface ArchivedMemoryRow {
  id: string;
  kind: string;
  tenant_id: string | null;
  dag_parent_id: string | null;
}

/** Stamps the archived copy of `memoryId` as having its markdown mirror cleaned at `at`; a busy store
 * leaves it unstamped for the reaper, since the change it follows has already committed. */
export function markMirrorCleaned(db: DatabaseSyncLike, memoryId: MemoryId, at: string): void {
  try {
    cachedStatement(db, `UPDATE raw_archive SET mirror_cleaned_at = ? WHERE memory_id = ?`).run(
      at,
      memoryId,
    );
  } catch (err) {
    if (!isSqliteBusy(err)) throw err;
    log.warnThenDebug(
      'archive-mirror-stamp-busy',
      `removed raw ${memoryId}; the store was busy, so the mirror reaper will re-check it on the next open`,
      errorFields(err),
    );
  }
}

/** A mirror left on disk would bring the archived row back on the next import; on failure the
 * reaper retries, as mirror_cleaned_at stays NULL. */
export function cleanArchivedMirrors(db: DatabaseSyncLike, files: StoreFiles, id: MemoryId): void {
  try {
    removeEntryMirrors(files.hippoRoot, id);
  } catch (mirrorErr) {
    log.error(
      `archiveRaw: mirror cleanup failed for ${id} (will retry via reaper on next openHippoDb): ` +
        `${errorMessage(mirrorErr)}`,
      errorFields(mirrorErr),
    );
    return;
  }
  markMirrorCleaned(db, id, files.clock().toISOString());
}

// Every id list binds as one JSON array, so each statement's text is the same for one row or many.
const IDS = 'SELECT value FROM json_each(?)';

/** The rows behind `ids`, in their order; throws for the first one that is missing or not raw. */
function readRawRows(db: DatabaseSyncLike, ids: readonly string[]): ArchivedMemoryRow[] {
  // SAFETY: the four selected columns are the interface's keys, each a memories column.
  const rows = cachedStatement(
    db,
    `SELECT id, kind, tenant_id, dag_parent_id FROM memories WHERE id IN (${IDS})`,
  ).all(JSON.stringify(ids)) as ArchivedMemoryRow[];
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.map((id) => {
    const row = byId.get(id);
    if (!row) throw new NotFoundError(memoryNotFoundText(id));
    const refusal = rawRemovalRefusal(row, true);
    if (refusal !== null) throw refusal;
    return row;
  });
}

function moveRowsToArchive(
  db: DatabaseSyncLike,
  rows: readonly ArchivedMemoryRow[],
  opts: ArchiveOptions,
): string {
  // GDPR: raw_archive stores ONLY metadata, never the original content; the archive_raw audit row
  // is the compliance trail, so the content is unrecoverable from here on.
  const archivedAt = handleStamp(db);
  const payloads = rows.map((row) => [
    row.id,
    JSON.stringify({
      redacted: true,
      archived_at: archivedAt,
      tenant_id: row.tenant_id ?? DEFAULT_TENANT_ID,
      kind: row.kind,
      reason: opts.reason,
    }),
  ]);
  cachedStatement(
    db,
    `INSERT INTO raw_archive (memory_id, archived_at, reason, archived_by, payload_json) ` +
      `SELECT json_extract(value, '$[0]'), ?, ?, ?, json_extract(value, '$[1]') FROM json_each(?) ORDER BY key`,
  ).run(archivedAt, opts.reason, opts.who, JSON.stringify(payloads));
  const ids = JSON.stringify(rows.map((row) => row.id));
  // Flip kind to 'archived' so the BEFORE DELETE trigger no longer fires, then delete.
  cachedStatement(db, `UPDATE memories SET kind = 'archived' WHERE id IN (${IDS})`).run(ids);
  cachedStatement(db, `DELETE FROM memories WHERE id IN (${IDS})`).run(ids);
  const parents = idsByTenant(rows.map((row) => [row.tenant_id ?? DEFAULT_TENANT_ID, row.id]));
  for (const [tenantId, gone] of parents) unlinkChildrenInTx(db, tenantId, gone);
  // Archived text must be unsearchable at commit, so a failed purge fails (and rolls back) the
  // whole archive.
  if (isFtsAvailable(db)) {
    cachedStatement(db, `DELETE FROM memories_fts WHERE id IN (${IDS})`).run(ids);
  }
  return archivedAt;
}

// Emit the archive_raw audit inside the SAVEPOINT so it commits atomically with the row deletion,
// attributed to each row's own tenant_id, not whatever HIPPO_TENANT the calling shell has set.
function auditArchive(
  db: DatabaseSyncLike,
  rows: readonly ArchivedMemoryRow[],
  opts: ArchiveOptions,
): void {
  const actor = opts.who || CLI_ACTOR;
  try {
    appendAuditEvents(
      db,
      rows.map((row) => ({
        tenantId: String(row.tenant_id ?? DEFAULT_TENANT_ID),
        actor,
        op: 'archive_raw' as const,
        targetId: row.id,
        metadata: { reason: opts.reason },
      })),
    );
  } catch (error) {
    // The archive itself has already succeeded; an unwritable audit table must not undo it.
    for (const row of rows) reportAuditWriteFailure('archive_raw', error, row.id);
  }
}

// Archiving a child under a level-2 summary marks the parent dirty, inside the SAVEPOINT so the
// dirty-mark commits atomically with the archive.
function markParentsDirty(
  db: DatabaseSyncLike,
  rows: readonly ArchivedMemoryRow[],
  who: string,
): void {
  const parents = new Map<string, string>();
  for (const row of rows) {
    if (row.dag_parent_id) {
      parents.set(String(row.dag_parent_id), String(row.tenant_id ?? DEFAULT_TENANT_ID));
    }
  }
  for (const [parent, tenant] of parents) {
    markSummaryDirtyInTx(db, { summaryId: parent, tenantId: tenant, actor: who || CLI_ACTOR });
  }
}

/** archiveRawMemory for every row in `ids` in one write scope, in the same few statements for
 * one row or many; throws, archiving none, if any is missing or not raw. Returns the
 * archived_at. */
export function archiveRawMemories(
  db: DatabaseSyncLike,
  ids: readonly string[],
  opts: ArchiveOptions,
): string {
  const rows = readRawRows(db, [...new Set(ids)]);
  // A SAVEPOINT when already inside a transaction (e.g. batchWriteAndDelete), so a throw here rolls
  // back only this archive.
  return withWriteScope(db, 'archive_raw', () => {
    const byTenant = idsByTenant(rows.map((row) => [row.tenant_id ?? DEFAULT_TENANT_ID, row.id]));
    for (const [tenantId, gone] of opts.derivedDone ? [] : byTenant) {
      const { reason: _reason, who, afterArchive: _hook, ...removal } = opts;
      removeDerivedRows(db, { ...removal, tenantId, ids: gone, actor: who || CLI_ACTOR });
    }
    const archivedAt = moveRowsToArchive(db, rows, opts);
    auditArchive(db, rows, opts);
    markParentsDirty(db, rows, opts.who);
    // afterArchive hook: connector idempotency markers (e.g. slack_event_log) must commit
    // atomically with the archive, so it runs INSIDE the SAVEPOINT; throwing rolls back both.
    for (const row of rows) opts.afterArchive?.(db, row.id);
    return archivedAt;
  });
}

/** The only way to remove a `kind='raw'` row: snapshots it into `raw_archive`, flips `kind` to
 * 'archived' so the append-only trigger allows the delete, all in one write scope that nests in
 * an outer transaction. Throws if the row is missing or not raw; returns the archived_at. */
export function archiveRawMemory(db: DatabaseSyncLike, id: string, opts: ArchiveOptions): string {
  return archiveRawMemories(db, [id], opts);
}

// Learn and session end read the same source again, so without a tombstone the text would come back.
const RELEARNED = new Set(['git-learn', 'git', 'auto-promote']);

/** Runs inside the delete's own write scope, so a crash never leaves the row gone and no tombstone. */
export function refuseRelearning(db: DatabaseSyncLike, row: MemoryEntry, actor: string): void {
  // A tombstone is tenant-wide, so one made from personal text would show its reason to everyone.
  if (!RELEARNED.has(row.source) || staysForReview(row) || isPersonalScope(row.scope)) return;
  insertRejectedValue(db, {
    tenantId: row.tenantId,
    digest: rejectionDigest(row.content),
    reason: 'forgotten, so hippo does not learn it again',
    rejectedBy: actor,
    rejectedAt: handleStamp(db),
    sourceMemoryId: row.id,
    normalizedChars: normalizeValueForRejection(row.content).length,
  });
}
