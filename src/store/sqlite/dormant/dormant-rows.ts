// The dormant_memories rows: the snapshot sleep keeps of a faded memory, read and written on the
// caller's handle.
import type { DatabaseSyncLike } from '../../../db/index.js';
import type { MemoryEntry } from '../../../base/memory/entry.js';
import { fromWire, toWire, type MemoryWire } from '../../../base/memory/memory-wire.js';
import { isObjectLike, isStringValue } from '../../../base/session/capture-contract.js';
import type { JsonValue } from '../../../base/util/json.js';
import type { SqlFragment } from '../../../db/sql.js';
import { EVERY_SCOPE } from '../runtime/rule-sql.js';
import { chunked } from '../../../base/util/chunked.js';
import { escapeLike } from '../../../base/util/escape.js';
import type { EntryFilter } from '../../../base/ports/store/reports.js';
import { parseStoredJson, warnDamagedColumn } from '../../../base/util/stored-json.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import type { DormantMove } from '../../../base/ports/store/consolidation.js';
import {
  dormantListCap,
  dormantTerms,
  type DormantMemory,
  type ListDormantOptions,
} from '../../../base/ports/store/dormant.js';
import { DORMANT_ORDER, orderSql } from '../../rules/order.js';
import type { DormantSnapshot } from '../../../base/ports/store/types.js';
import { narrowingAnd, type FilterColumn } from '../entries/entry-filter.js';
import { tenantAnd } from '../runtime/tenant.js';
import { withoutNeighbours } from '../../../base/util/beside-line.js';

// SAFETY: every read cast to this row selects DORMANT_COLUMNS; scripts/checks/check-row-casts.mjs proves
// it.
interface DormantRow {
  tenant_id: string;
  id: string;
  content: string;
  entry_json: string;
  reason: string;
  strength: number;
  dormant_at: string;
}
const DORMANT_COLUMNS = 'tenant_id, id, content, entry_json, reason, strength, dormant_at';

/** Insert (or refresh) the dormant snapshot for `move.entry`; the caller deletes the `memories`
 * row in the same transaction. */
export function insertDormantRow(db: DatabaseSyncLike, move: DormantMove): void {
  cachedStatement(
    db,
    `
    INSERT INTO dormant_memories (tenant_id, id, content, entry_json, reason, strength, dormant_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(tenant_id, id) DO UPDATE SET
      content = excluded.content,
      entry_json = excluded.entry_json,
      reason = excluded.reason,
      strength = excluded.strength,
      dormant_at = excluded.dormant_at
  `,
  ).run(
    move.entry.tenantId,
    move.entry.id,
    move.entry.content,
    JSON.stringify(toWire(withoutNeighbours(move.entry))),
    move.reason,
    move.strength,
    move.dormantAt,
  );
}

/** What entry_json may hold: the wire keys, whose tenant is `tenant_id`, or a 1.x snapshot,
 * whose tenant is `tenantId`; a 1.x `summary_dirty` is 0|1. */
type StoredSnapshot = Omit<MemoryWire, 'tenant_id' | 'summary_dirty'> & {
  summary_dirty?: boolean | 0 | 1;
} & ({ tenant_id: string } | { tenantId: string });

function toCurrentEntry(snapshot: StoredSnapshot): MemoryEntry {
  if ('tenant_id' in snapshot) {
    const { summary_dirty, ...rest } = snapshot;
    return fromWire({ ...rest, summary_dirty: summary_dirty === true || summary_dirty === 1 });
  }
  const { tenantId, summary_dirty, ...rest } = snapshot;
  return fromWire({
    ...rest,
    tenant_id: tenantId,
    summary_dirty: summary_dirty === true || summary_dirty === 1,
  });
}

/** Parse a stored snapshot back into a MemoryEntry, or null when the row no longer matches it
 * (edited by hand, or truncated). */
function parseSnapshot(row: DormantRow): MemoryEntry | null {
  const site = { table: 'dormant_memories', id: row.id, column: 'entry_json' };
  // A row that will not parse, or parses to another shape or identity, is not restorable.
  const parsed = parseStoredJson(site, row.entry_json);
  if (parsed === undefined) return null;
  const entry = isStoredSnapshot(parsed) ? toCurrentEntry(parsed) : undefined;
  if (
    entry === undefined ||
    entry.id !== row.id ||
    entry.tenantId !== row.tenant_id ||
    entry.content !== row.content
  ) {
    warnDamagedColumn(site, 'wrong shape');
    return null;
  }
  return entry;
}

/** The part of a parsed entry_json that toCurrentEntry reads without a guard; the row's tenant
 * is compared after. */
function isStoredSnapshot(value: JsonValue): value is JsonValue & StoredSnapshot {
  return (
    isObjectLike(value) &&
    'id' in value &&
    isStringValue(value.id) &&
    'content' in value &&
    isStringValue(value.content)
  );
}

function rowToDormantMemory(row: DormantRow): DormantMemory {
  const entry = parseSnapshot(row);
  const memory: DormantMemory = {
    id: row.id,
    tenantId: row.tenant_id,
    content: row.content,
    tags: entry && Array.isArray(entry.tags) ? entry.tags.map(String) : [],
    strength: row.strength,
    reason: row.reason,
    dormantAt: row.dormant_at,
  };
  if (!entry) return memory;
  if (entry.dagParentId) memory.dagParentId = entry.dagParentId;
  if (entry.leadIn) memory.leadIn = entry.leadIn;
  return { ...memory, source: entry.source, created: entry.created };
}

/** A field of the snapshot JSON, NULL when the stored text is not valid JSON. */
export const entryField = (field: string): string =>
  `CASE WHEN json_valid(entry_json) THEN json_extract(entry_json, '$.${field}') END`;

// The snapshot's scope as a `scope` column, so recall-scope's SQL fragments read it as they read
// memories.scope.
const DORMANT_WITH_SCOPE = `(SELECT *, ${entryField('scope')} AS scope FROM dormant_memories)`;

/** A tenant's dormant memories whose scope `admit` passes, newest first, optionally filtered by
 * search terms. */
export function listDormantRows(
  db: DatabaseSyncLike,
  tenantId: string,
  opts: ListDormantOptions = {},
  admit: SqlFragment = EVERY_SCOPE,
): DormantMemory[] {
  const terms = dormantTerms(opts);
  const termClauses = terms.map(() => ` AND content LIKE ? ESCAPE '\\'`).join('');
  const rows = cachedStatement(
    db,
    `SELECT ${DORMANT_COLUMNS}
       FROM ${DORMANT_WITH_SCOPE}
      WHERE tenant_id = ?${opts.id === undefined ? '' : ' AND id = ?'} AND ${admit.sql}${termClauses}
      ORDER BY ${orderSql(DORMANT_ORDER)}
      LIMIT ?`,
  ).all(
    tenantId,
    ...(opts.id === undefined ? [] : [opts.id]),
    ...admit.params,
    ...terms.map((t) => `%${escapeLike(t)}%`),
    dormantListCap(opts),
  ) as DormantRow[];
  return rows.map(rowToDormantMemory);
}

/** A tenant's stored dormant snapshot, or null when it has none with that id (another tenant's
 * id reads as absent). */
export function readDormantSnapshot(
  db: DatabaseSyncLike,
  tenantId: string,
  id: string,
): DormantSnapshot | null {
  const row = cachedStatement(
    db,
    `SELECT ${DORMANT_COLUMNS}
       FROM dormant_memories WHERE tenant_id = ? AND id = ?`,
  ).get(tenantId, id) as DormantRow | undefined;
  return row ? toSnapshot(row) : null;
}

/** A snapshot's field for each filter column: the row's own id, else its entry's wire field of
 * the same name. */
const snapshotColumn = (column: FilterColumn): string =>
  column === 'id' ? 'id' : entryField(column === 'tags_json' ? 'tags' : column);

/** Readable snapshots whose entry `filter` keeps, by tenant then id; a malformed snapshot is passed
 * over, not an error.
 */
export function dormantSnapshotsWhere(
  db: DatabaseSyncLike,
  filter: EntryFilter,
): DormantSnapshot[] {
  const { tenantId, ...narrowing } = filter;
  const where = narrowingAnd(narrowing, snapshotColumn);
  const tenant = tenantAnd(tenantId);
  const rows = cachedStatement(
    db,
    `SELECT ${DORMANT_COLUMNS} FROM dormant_memories WHERE 1${where.sql}${tenant.sql} ORDER BY tenant_id, id`,
  ).all(...where.params, ...tenant.params) as DormantRow[];
  return rows.flatMap((row) => toSnapshot(row) ?? []);
}

function toSnapshot(row: DormantRow): DormantSnapshot | null {
  const entry = parseSnapshot(row);
  return entry
    ? { entry, reason: row.reason, strength: row.strength, dormantAt: row.dormant_at }
    : null;
}

/** The ids of a tenant's dormant facts that were extracted from one of `sourceIds`. */
export function dormantFactIds(
  db: DatabaseSyncLike,
  tenantId: string,
  sourceIds: readonly string[],
): string[] {
  const rows = cachedStatement(
    db,
    `SELECT id FROM dormant_memories WHERE tenant_id = ?
       AND ${entryField('extracted_from')} IN (SELECT value FROM json_each(?))`,
  ).all(tenantId, JSON.stringify(sourceIds)) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/** Put `entry` in place of a tenant's dormant memory `id`, keeping when and why that one went
 * dormant. */
export function replaceDormantEntry(
  db: DatabaseSyncLike,
  tenantId: string,
  id: string,
  entry: MemoryEntry,
): void {
  cachedStatement(
    db,
    `UPDATE dormant_memories SET id = ?, content = ?, entry_json = ? WHERE tenant_id = ? AND id = ?`,
  ).run(entry.id, entry.content, JSON.stringify(toWire(entry)), tenantId, id);
}

/** Whether a tenant has a dormant memory with this id whose scope `admit` passes (snapshot
 * readable or not). */
export function hasDormantRow(
  db: DatabaseSyncLike,
  tenantId: string,
  id: string,
  admit: SqlFragment = EVERY_SCOPE,
): boolean {
  return (
    cachedStatement(
      db,
      `SELECT 1 FROM ${DORMANT_WITH_SCOPE} WHERE tenant_id = ? AND id = ? AND ${admit.sql}`,
    ).get(tenantId, id, ...admit.params) !== undefined
  );
}

/** Delete a tenant's dormant memory. Returns false when there was none. */
export function deleteDormantRow(db: DatabaseSyncLike, tenantId: string, id: string): boolean {
  const result = cachedStatement(
    db,
    `DELETE FROM dormant_memories WHERE tenant_id = ? AND id = ?`,
  ).run(tenantId, id);
  return Number(result.changes ?? 0) > 0;
}

/**
 * The columns a text match reads from one dormant memory; source and scope are null when its
 * snapshot will not parse.
 */
// SAFETY: every read cast to this row selects DORMANT_TEXT_COLUMNS; scripts/checks/check-row-casts.mjs
// proves it.
interface DormantText {
  readonly id: string;
  readonly content: string;
  readonly lead_in: string | null;
  readonly source: string | null;
  readonly scope: string | null;
}

const DORMANT_TEXT_COLUMNS =
  `id, content, ${entryField('lead_in')} AS lead_in, ${entryField('source')} AS source, ` +
  `${entryField('scope')} AS scope`;

/**
 * Up to `limit` of a tenant's dormant memories with ids after `afterId`, by id, with the columns a
 * text match reads.
 */
export function dormantTextsPage(
  db: DatabaseSyncLike,
  tenantId: string,
  page: { readonly limit: number; readonly afterId: string },
): DormantText[] {
  return cachedStatement(
    db,
    `SELECT ${DORMANT_TEXT_COLUMNS} FROM dormant_memories WHERE tenant_id = ? AND id > ? ORDER BY id LIMIT ?`,
  ).all(tenantId, page.afterId, page.limit) as DormantText[];
}

/** The text columns of a tenant's dormant memories with these ids, one query per chunk. */
export function dormantTextsByIds(
  db: DatabaseSyncLike,
  tenantId: string,
  ids: readonly string[],
): Map<string, DormantText> {
  const byId = new Map<string, DormantText>();
  for (const chunk of chunked([...new Set(ids)])) {
    const rows = cachedStatement(
      db,
      `SELECT ${DORMANT_TEXT_COLUMNS} FROM dormant_memories ` +
        `WHERE tenant_id = ? AND id IN (SELECT value FROM json_each(?))`,
    ).all(tenantId, JSON.stringify(chunk)) as DormantText[];
    for (const row of rows) byId.set(row.id, row);
  }
  return byId;
}

/** A tenant's dormant snapshots with these ids that still read back, one query per chunk. */
export function dormantSnapshotsByIds(
  db: DatabaseSyncLike,
  tenantId: string,
  ids: readonly string[],
): Map<string, DormantSnapshot> {
  const byId = new Map<string, DormantSnapshot>();
  for (const chunk of chunked([...new Set(ids)])) {
    const rows = cachedStatement(
      db,
      `SELECT ${DORMANT_COLUMNS}
         FROM dormant_memories WHERE tenant_id = ? AND id IN (SELECT value FROM json_each(?))`,
    ).all(tenantId, JSON.stringify(chunk)) as DormantRow[];
    for (const row of rows) {
      const snapshot = toSnapshot(row);
      if (snapshot) byId.set(row.id, snapshot);
    }
  }
  return byId;
}
