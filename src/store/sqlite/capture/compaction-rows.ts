// The `compactions` table: one row per Claude Code compaction, and the reads project merge makes
// over it.
import type { DatabaseSyncLike } from '../../../db/index.js';
import { originInSql, saveScopeSql } from '../runtime/rule-sql.js';
import { SPOOL_PREFIX } from './spool-request-id.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { tableExists } from '../../../db/tables.js';
import { notSupersededIn } from '../../../db/sql-predicates.js';
import { moveOneStatus } from '../runtime/status-transitions.js';
import type { CompactionOrigin } from '../../../base/ports/store/project-tags.js';
import type { OriginMoveOptions } from '../entries/entry-writes.js';

export type CompactionStatus = 'started' | 'summarised' | 'done' | 'no-summary';

// SAFETY: every read cast to this row selects COLUMNS; scripts/checks/check-row-casts.mjs proves it.
export interface CompactionRow {
  tenant_id: string;
  id: string;
  session_id: string;
  origin_project: string;
  compact_trigger: string | null;
  cwd: string | null;
  transcript_path: string | null;
  snapshot_saved: number;
  started_at: string;
  summarised_at: string | null;
  summary: string | null;
  items_json: string | null;
  items_written: number;
  status: CompactionStatus;
}

// SAFETY: every read cast to this row selects all its keys; scripts/checks/check-row-casts.mjs proves it.
interface HeldMemoryRow {
  id: string;
  source_session_id: string | null;
  content: string;
}

interface StartedCompactionInput {
  readonly id: string;
  readonly sessionId: string;
  readonly originProject: string;
  readonly trigger: string | null;
  readonly cwd: string | null;
  readonly transcriptPath: string | null;
  readonly startedAt: string;
}

interface SummarizedUpdate {
  readonly summary: string;
  readonly itemsJson: string;
  readonly summarizedAt: string;
  readonly requestId?: string;
}

interface SummarizedInsert extends SummarizedUpdate {
  readonly id: string;
}

type SummarizedInsertMeta = Omit<StartedCompactionInput, 'id'>;

const COLUMNS =
  'tenant_id, id, session_id, origin_project, compact_trigger, cwd, transcript_path, snapshot_saved, started_at, ' +
  'summarised_at, summary, items_json, items_written, status';

function listRows(
  db: DatabaseSyncLike,
  where: string,
  ...params: Array<string | number>
): CompactionRow[] {
  return cachedStatement(db, `SELECT ${COLUMNS} FROM compactions WHERE ${where}`).all(
    ...params,
  ) as CompactionRow[];
}

export function compactionRowsByRequest(
  db: DatabaseSyncLike,
  tenantId: string,
  requestId: string,
): CompactionRow[] {
  return listRows(db, 'tenant_id = ? AND request_id = ?', tenantId, requestId);
}

/** A session's start window, both bounds ISO strings. */
interface LatestStartedOptions {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly notAfter: string;
  readonly notBefore: string;
}

/** The session's newest `started` row with a start in [`notBefore`, `notAfter`], both ISO
 * strings. */
export function latestStartedRows(
  db: DatabaseSyncLike,
  { tenantId, sessionId, notAfter, notBefore }: LatestStartedOptions,
): CompactionRow[] {
  return listRows(
    db,
    `tenant_id = ? AND session_id = ? AND status = 'started' AND started_at <= ? AND started_at >= ? ORDER BY ` +
      `started_at DESC, id DESC LIMIT 1`,
    tenantId,
    sessionId,
    notAfter,
    notBefore,
  );
}

/** The records a sleep may replay. A caller's record is not one: it holds no scope, and the caller
 * sends it again under the same id. */
export const REPLAYED_SQL = `(request_id IS NULL OR request_id LIKE '${SPOOL_PREFIX}%')`;

/** `summarised` rows a sleep may replay, whose summary is older than `summarizedBefore`, an ISO
 * string. */
export function stalledSummarizedRows(
  db: DatabaseSyncLike,
  tenantId: string,
  summarizedBefore: string,
): CompactionRow[] {
  return listRows(
    db,
    `tenant_id = ? AND status = 'summarised' AND summarised_at < ? AND ${REPLAYED_SQL}`,
    tenantId,
    summarizedBefore,
  );
}

/** A tenant's open start window, both bounds ISO strings. */
interface OpenTranscriptOptions {
  readonly tenantId: string;
  readonly startedBefore: string;
  readonly startedAfter: string;
}

/** `started` rows with a transcript whose start lies between `startedAfter` and `startedBefore`,
 * oldest first. */
export function openTranscriptRows(
  db: DatabaseSyncLike,
  { tenantId, startedBefore, startedAfter }: OpenTranscriptOptions,
): CompactionRow[] {
  return listRows(
    db,
    `tenant_id = ? AND status = 'started' AND started_at < ? AND started_at > ? AND transcript_path IS NOT NULL ` +
      `ORDER BY started_at`,
    tenantId,
    startedBefore,
    startedAfter,
  );
}

export function insertStartedCompaction(
  db: DatabaseSyncLike,
  tenantId: string,
  start: StartedCompactionInput,
): void {
  cachedStatement(
    db,
    `INSERT INTO compactions(tenant_id, id, session_id, origin_project, compact_trigger, cwd, transcript_path, ` +
      `started_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    tenantId,
    start.id,
    start.sessionId,
    start.originProject,
    start.trigger,
    start.cwd,
    start.transcriptPath,
    start.startedAt,
  );
}

/** Moves a `started` row to `summarised`; false when another process already moved it. */
export function markCompactionSummarized(
  db: DatabaseSyncLike,
  tenantId: string,
  id: string,
  update: SummarizedUpdate,
): boolean {
  const { summary, itemsJson, summarizedAt, requestId } = update;
  // Only a caller names the column, so a store from before it was added still takes local writes.
  const stamp = requestId === undefined ? [] : [requestId];
  const result = cachedStatement(
    db,
    `UPDATE compactions SET summary = ?, items_json = ?, summarised_at = ?, status = ` +
      `'summarised'${stamp.length === 0 ? '' : ', request_id = ?'}
     WHERE tenant_id = ? AND id = ? AND status = 'started'`,
  ).run(summary, itemsJson, summarizedAt, ...stamp, tenantId, id);
  return (result.changes ?? 0) > 0;
}

export function insertSummarizedCompaction(
  db: DatabaseSyncLike,
  tenantId: string,
  meta: SummarizedInsertMeta,
  row: SummarizedInsert,
): void {
  const { id, summary, itemsJson, summarizedAt, requestId } = row;
  // Only a caller names the column, so a store from before it was added still takes local writes.
  const stamp = requestId === undefined ? [] : [requestId];
  const [col, mark] = stamp.length === 0 ? ['', ''] : [', request_id', ', ?'];
  cachedStatement(
    db,
    `INSERT INTO compactions(tenant_id, id, session_id, origin_project, compact_trigger, cwd, transcript_path, ` +
      `started_at, summarised_at, summary, items_json, status${col})\n     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ` +
      `'summarised'${mark})`,
  ).run(
    tenantId,
    id,
    meta.sessionId,
    meta.originProject,
    meta.trigger,
    meta.cwd,
    meta.transcriptPath,
    meta.startedAt,
    summarizedAt,
    summary,
    itemsJson,
    ...stamp,
  );
}

export function markSnapshotSavedRow(
  db: DatabaseSyncLike,
  tenantId: string,
  recordId: string,
): void {
  cachedStatement(
    db,
    `UPDATE compactions SET snapshot_saved = 1 WHERE tenant_id = ? AND id = ?`,
  ).run(tenantId, recordId);
}

export function compactionProgress(
  db: DatabaseSyncLike,
  tenantId: string,
  id: string,
): { status: CompactionStatus; items_written: number } | undefined {
  return cachedStatement(
    db,
    `SELECT status, items_written FROM compactions WHERE tenant_id = ? AND id = ?`,
  ).get(tenantId, id) as { status: CompactionStatus; items_written: number } | undefined;
}

export function markCompactionDone(
  db: DatabaseSyncLike,
  tenantId: string,
  id: string,
  itemsWritten: number,
): void {
  moveOneStatus(db, 'compactionDone', {
    tenantId,
    id,
    to: 'done',
    set: { items_written: itemsWritten },
  });
}

/** Rows changed: 1 when the `started` row was closed, 0 when it had already moved. */
export function closeStartedWithoutSummary(
  db: DatabaseSyncLike,
  tenantId: string,
  id: string,
): number {
  const result = cachedStatement(
    db,
    `UPDATE compactions SET status = 'no-summary' WHERE tenant_id = ? AND id = ? AND status = 'started'`,
  ).run(tenantId, id);
  return Number(result.changes ?? 0);
}

/** A session and the ISO start its next compaction must follow. */
interface NextCompactionOptions {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly after: string;
}

export function nextCompactionStart(
  db: DatabaseSyncLike,
  { tenantId, sessionId, after }: NextCompactionOptions,
): string | null {
  const row = cachedStatement(
    db,
    `SELECT MIN(started_at) AS at FROM compactions WHERE tenant_id = ? AND session_id = ? AND started_at > ?`,
  ).get(tenantId, sessionId, after) as { at: string | null } | undefined;
  return row?.at ?? null;
}

/** Live rows of one tenant and origin set that default recall shows, and those of `scope`; only
 * the pins when `pinnedOnly`. */
export function heldMemoryRows(
  db: DatabaseSyncLike,
  tenantId: string,
  origins: readonly string[],
  pinnedOnly = false,
  scope?: string | null,
): HeldMemoryRow[] {
  const admit = saveScopeSql(scope);
  return cachedStatement(
    db,
    `SELECT id, source_session_id, content FROM memories WHERE tenant_id = ? AND ${originInSql(origins)} AND ` +
      `${notSupersededIn()} AND kind != 'raw'${pinnedOnly ? ' AND pinned = 1' : ''}
       AND ${admit.sql}`,
  ).all(tenantId, ...origins, ...admit.params) as HeldMemoryRow[];
}

// SAFETY: every read cast to this row selects all its keys; scripts/checks/check-row-casts.mjs proves it.
interface CompactionTextRow {
  id: string;
  summary: string | null;
  items_json: string | null;
}

/** Takes each text out of the tenant's compaction records, in the caller's transaction. Nothing reads
 * a record's text once its items are saved. */
export function dropCompactionTexts(
  db: DatabaseSyncLike,
  tenantId: string,
  texts: readonly string[],
): void {
  // A store that lost the table still opens.
  if (!tableExists(db, 'compactions')) return;
  const pairs = texts.map((text) => ({ text, quoted: JSON.stringify(text).slice(1, -1) }));
  const rows = cachedStatement(
    db,
    `SELECT id, summary, items_json FROM compactions
     WHERE tenant_id = ? AND EXISTS (SELECT 1 FROM json_each(?) AS gone WHERE
       instr(summary, gone.value ->> 'text') > 0 OR instr(items_json, gone.value ->> 'quoted') > 0)`,
  ).all(tenantId, JSON.stringify(pairs)) as CompactionTextRow[];
  for (const row of rows) {
    let { summary, items_json: items } = row;
    for (const { text, quoted } of pairs) {
      if (summary?.includes(text)) summary = summary.replaceAll(text, () => '');
      // The list joins an item of two lines, so the summary cannot be searched for it and goes.
      else if (items?.includes(quoted)) summary = null;
      items = items?.replaceAll(quoted, () => '') ?? null;
    }
    cachedStatement(
      db,
      'UPDATE compactions SET summary = ?, items_json = ? WHERE tenant_id = ? AND id = ?',
    ).run(summary, items, tenantId, row.id);
  }
}

export function restampCompactionOrigin(
  db: DatabaseSyncLike,
  { tenantId, from, into }: OriginMoveOptions,
): number {
  return Number(
    cachedStatement(
      db,
      `UPDATE compactions SET origin_project = ? WHERE tenant_id = ? AND origin_project = ?`,
    ).run(into, tenantId, from).changes ?? 0,
  );
}

// SAFETY: every read cast to this row selects all its keys; scripts/checks/check-row-casts.mjs proves it.
type CompactionOriginRow = CompactionOrigin;

/** Each distinct project name, transcript and working folder of the tenant's compactions, in one
 * read. */
export function compactionOrigins(db: DatabaseSyncLike, tenantId: string): CompactionOrigin[] {
  return cachedStatement(
    db,
    'SELECT DISTINCT origin_project AS origin, transcript_path AS transcript, cwd FROM compactions WHERE tenant_id = ?',
  ).all(tenantId) as CompactionOriginRow[];
}
