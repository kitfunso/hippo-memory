import { cachedStatement } from '../../../db/statement-cache.js';
import { DEFAULT_TENANT_ID } from '../../../base/util/tenant.js';
import type { MemoryEntry } from '../../../base/memory/entry.js';
import { isoInstant } from '../../../base/memory/created-stamp.js';
import {
  type DatabaseSyncLike,
  ftsRowCounts,
  isFtsAvailable,
  repairFtsDrift,
  setFtsInSync,
} from '../../../db/index.js';
import { fallbackOrigin, type Host } from '../../../host/host.js';
import { originFromSource } from '../../../host/project-identity.js';
import { CrossTenantIdError } from '../../../base/errors/api-errors.js';
import { checkRejectionGuard } from '../review/rejection.js';
import { errorMessage, log, errorFields } from '../../../base/util/log.js';
import type { StoreFiles } from '../runtime/open.js';
import { chunked } from '../../../base/util/chunked.js';
import { MEMORY_ROW_COLUMNS } from '../runtime/rows.js';
import { placeholders, rowsPerStatement, valuesRows } from '../../../db/sql.js';
import { getMeta, META_KEY, raiseMinBinary, setMeta } from '../../../db/meta.js';
import { duplicateHash, identityText } from '../../../base/util/same-text.js';
import { LEAD_IN_MIN_BINARY } from '../../../base/util/version.js';
import { findableText } from '../../../base/memory/lead-in.js';
import { besideParts, ownLeadIn } from '../../../base/util/beside-line.js';
import { searchTags } from '../../../base/util/trust-tags.js';
import { handleSqlStamp } from '../runtime/handle-clock.js';
import { hasZeroByte, markZeroBytes } from '../../../base/util/zero-byte.js';

/** A 2.x JS caller's `tenant_id` would otherwise fall through to the default tenant without a
 * sound. */
function rejectLegacyTenantKey(entry: MemoryEntry): void {
  if (Object.hasOwn(entry, 'tenant_id') && entry.tenantId === undefined) {
    throw new TypeError('tenant_id was renamed to tenantId in 3.0');
  }
}

/** With `leaveIndex` the caller writes the full-text rows, as a batch does in one scan. */
export function upsertEntryRow(
  db: DatabaseSyncLike,
  entry: MemoryEntry,
  { leaveIndex = false } = {},
): void {
  rejectLegacyTenantKey(entry);
  const tenantId = entry.tenantId ?? DEFAULT_TENANT_ID;
  checkRejectionGuard(db, {
    tenantId,
    entryId: entry.id,
    content: entry.content,
    leadIn: entry.leadIn,
  });
  const isNew = upsertMemoryRow(db, entry);
  if (!leaveIndex) syncFtsRow(db, entry, isNew);
}

/** The row alone, with no rejection guard or full-text row, for `upsertEntryRow` and for
 * `batchWriteAndDelete`, which probes tombstones and indexes per batch. Throws
 * CrossTenantIdError before writing when another tenant holds the id (the existence probe reads
 * the holder, so the hot path pays no extra read). Returns whether the row is new. */
export function upsertMemoryRow(db: DatabaseSyncLike, entry: MemoryEntry): boolean {
  const holder = db.prepare(`SELECT tenant_id FROM memories WHERE id = ?`).get(entry.id) as
    | { tenant_id: string }
    | undefined;
  if (holder !== undefined && holder.tenant_id !== (entry.tenantId ?? DEFAULT_TENANT_ID)) {
    throw new CrossTenantIdError(entry.id);
  }
  noteLeadIns(db, [entry]);
  db.prepare(UPSERT_MEMORY_SQL).run(...memoryRowValues(entry), handleSqlStamp(db));
  return holder === undefined;
}

// The duplicate read's key goes with every row write; no read selects it, so it stays out of
// MEMORY_ROW_COLUMNS.
const WRITTEN_COLUMNS = [...MEMORY_ROW_COLUMNS, 'duplicate_hash'] as const;
const UPDATED_COLUMNS = WRITTEN_COLUMNS.slice(1);

const UPSERT_MEMORY_SQL =
  `INSERT INTO memories(${WRITTEN_COLUMNS.join(', ')}, updated_at) ` +
  `VALUES (${placeholders(WRITTEN_COLUMNS.length + 1)}) ` +
  `ON CONFLICT(id) DO UPDATE SET ${UPDATED_COLUMNS.map((c) => `${c} = excluded.${c}`).join(', ')}, ` +
  `updated_at = excluded.updated_at`;

/** Rewrites rows already in `memories` as the upsert's update arm does, one UPDATE per chunk of
 * rows. The caller owns the transaction, the rejection guard and the full-text rows. */
export function updateMemoryRows(db: DatabaseSyncLike, entries: readonly MemoryEntry[]): void {
  noteLeadIns(db, entries);
  const set = UPDATED_COLUMNS.map((c) => `${c} = v.${c}`).join(', ');
  const stamp = handleSqlStamp(db);
  for (const chunk of chunked(entries, rowsPerStatement(WRITTEN_COLUMNS.length))) {
    cachedStatement(
      db,
      `WITH v(${WRITTEN_COLUMNS.join(', ')}) AS (VALUES ${valuesRows(chunk.length, WRITTEN_COLUMNS.length)}) ` +
        `UPDATE memories SET ${set}, updated_at = ? FROM v WHERE memories.id = v.id`,
    ).run(...chunk.flatMap(memoryRowValues), stamp);
  }
}

// An older sleep groups rows by content alone and would fold two lead-in rows, so the first one
// shuts it out. Neighbours are only context, so they shut out nothing and leave a sign for the
// removals that must look into them.
function noteLeadIns(db: DatabaseSyncLike, entries: readonly MemoryEntry[]): void {
  if (entries.some(ownLeadIn)) raiseMinBinary(db, LEAD_IN_MIN_BINARY);
  if (!entries.some(({ leadIn }) => besideParts(leadIn))) return;
  if (getMeta(db, META_KEY.neighboursKept) === '') setMeta(db, META_KEY.neighboursKept, '1');
}

// Storage spells "no successor" one way: a blank link is stored as none. Whitespace stays a link.
function storedLink(link: string | null | undefined): string | null {
  return link === '' ? null : (link ?? null);
}

/** Bind values for WRITTEN_COLUMNS, in its order. */
function memoryRowValues(entry: MemoryEntry): Array<string | number | null> {
  // Markdown rebuilds, imports and add-ons pass stamps as written; only toISOString text sorts by
  // time in SQL.
  const created = isoInstant(entry.created) ?? entry.created;
  return [
    entry.id,
    created,
    entry.lastRetrieved,
    entry.retrievalCount,
    entry.strength,
    entry.halfLifeDays,
    entry.layer,
    JSON.stringify(entry.tags ?? []),
    entry.emotionalValence,
    entry.schemaFit,
    entry.source,
    entry.outcomeScore,
    entry.outcomePositive ?? 0,
    entry.outcomeNegative ?? 0,
    JSON.stringify(entry.conflictsWith ?? []),
    entry.pinned ? 1 : 0,
    entry.confidence,
    entry.content,
    entry.leadIn || null,
    JSON.stringify(entry.parents ?? []),
    entry.starred ? 1 : 0,
    entry.traceOutcome ?? null,
    entry.sourceSessionId ?? null,
    entry.validFrom ?? created,
    storedLink(entry.supersededBy),
    entry.extractedFrom ?? null,
    entry.dagLevel ?? 0,
    entry.dagParentId ?? null,
    entry.kind ?? 'distilled',
    entry.scope ?? null,
    entry.owner ?? null,
    entry.artifactRef ?? null,
    entry.tenantId ?? DEFAULT_TENANT_ID,
    entry.originProject ?? null,
    entry.descendantCount ?? 0,
    entry.earliestAt ?? null,
    entry.latestAt ?? null,
    entry.dagLevel3BuiltAt ?? null,
    duplicateHash(identityText(entry)),
  ];
}

// A failed index write makes the in-sync flag untrue, so reads skip the index until sleep recounts
// it.
function markFtsDrifted(db: DatabaseSyncLike): void {
  try {
    setFtsInSync(db, false);
  } catch (err) {
    log.warnThenSample(
      'fts-sync',
      `could not clear the FTS in-sync flag: ${errorMessage(err)}`,
      errorFields(err),
    );
  }
}

export function syncFtsRow(
  db: DatabaseSyncLike,
  entry: Pick<MemoryEntry, 'id' | 'content' | 'tags' | 'leadIn'>,
  isNewRow = false,
): void {
  if (!isFtsAvailable(db)) return;
  try {
    if (!isNewRow) db.prepare(`DELETE FROM memories_fts WHERE id = ?`).run(entry.id);
    db.prepare(`INSERT INTO memories_fts(id, content, tags) VALUES (?, ?, ?)`).run(
      entry.id,
      findableText(entry),
      searchTags(entry.tags).join(' '),
    );
  } catch (err) {
    markFtsDrifted(db);
    // The memories table stays authoritative; a stale FTS row only costs recall quality, so the
    // write goes on.
    log.warnThenSample(
      'fts-sync',
      `FTS index update failed for ${entry.id}; keyword recall may miss it: ${errorMessage(err)}`,
      errorFields(err),
    );
  }
}

export function ftsRowExists(db: DatabaseSyncLike, id: string): boolean {
  return db.prepare('SELECT id FROM memories_fts WHERE id = ?').get(id) !== undefined;
}

export function deleteFtsRow(db: DatabaseSyncLike, id: string): void {
  if (!isFtsAvailable(db)) return;
  try {
    db.prepare(`DELETE FROM memories_fts WHERE id = ?`).run(id);
  } catch (err) {
    markFtsDrifted(db);
    log.warnThenSample(
      'fts-delete',
      `FTS index delete failed for ${id}; recall may return a stale hit: ${errorMessage(err)}`,
      errorFields(err),
    );
  }
}

/** One set delete for `staleIds`, because `id` is UNINDEXED and each delete by id scans the
 * whole index; then one insert per row. */
export function replaceFtsRows(
  db: DatabaseSyncLike,
  rows: readonly Pick<MemoryEntry, 'id' | 'content' | 'leadIn' | 'tags'>[],
  staleIds: readonly string[],
): void {
  if (!isFtsAvailable(db)) return;
  let kept: ReadonlySet<string> = new Set();
  if (staleIds.length > 0) {
    try {
      db.prepare(`DELETE FROM memories_fts WHERE id IN (SELECT value FROM json_each(?))`).run(
        JSON.stringify(staleIds),
      );
    } catch (err) {
      // Their old rows are still indexed, so inserting them again would index an id twice; only new
      // ids go in.
      kept = new Set(staleIds);
      markFtsDrifted(db);
      log.warnThenSample(
        'fts-delete',
        `FTS index delete failed for ${staleIds.length} row(s); recall may return a stale hit: ${errorMessage(err)}`,
        errorFields(err),
      );
    }
  }
  const toInsert = rows.filter((row) => !kept.has(row.id));
  if (toInsert.length === 0) return;
  const insert = db.prepare(`INSERT INTO memories_fts(id, content, tags) VALUES (?, ?, ?)`);
  for (const row of toInsert) {
    try {
      insert.run(row.id, findableText(row), searchTags(row.tags).join(' '));
    } catch (err) {
      markFtsDrifted(db);
      log.warnThenSample(
        'fts-sync',
        `FTS index update failed for ${row.id}; keyword recall may miss it: ${errorMessage(err)}`,
        errorFields(err),
      );
    }
  }
}

/** Row counts of a full-text index that has drifted from `memories`, re-synced after the count
 * when `repair`; null when the two agree or there is no index. */
export function ftsDrift(
  db: DatabaseSyncLike,
  repair: boolean,
): { memories: number; fts: number } | null {
  if (!isFtsAvailable(db)) return null;
  const counts = ftsRowCounts(db);
  if (counts === null) return null;
  if (counts.memories === counts.fts) {
    setFtsInSync(db, true);
    return null;
  }
  if (repair) repairFtsDrift(db);
  return counts;
}

/** The entry with a sign in place of each zero byte: the rejection guard, the row, the full-text index
 * and the mirror file must all see the one text a read gives back. */
function wholeText(entry: MemoryEntry): MemoryEntry {
  if (![entry.content, entry.leadIn, entry.scope].some((text) => text && hasZeroByte(text))) {
    return entry;
  }
  return {
    ...entry,
    content: markZeroBytes(entry.content),
    leadIn: entry.leadIn && markZeroBytes(entry.leadIn),
    scope: entry.scope && markZeroBytes(entry.scope),
  };
}

/** The entry as every write path stores it: its whole text, and origin_project stamped from the
 * store's own location (parent of `<project>/.hippo`; the home store is '' = user-global) when never
 * stamped; returns a copy. NULL is PRESERVED: it means no
 * known project and ambient context denies it, so a writeback must not launder it. */
export function stampOriginProject(
  { host, hippoRoot }: StoreFiles,
  entry: MemoryEntry,
): MemoryEntry {
  const whole = wholeText(entry);
  if (whole.originProject !== undefined) return whole;
  return { ...whole, originProject: fallbackOrigin(host, hippoRoot) };
}

/** Import-time variant for a mirror with no origin field (an explicit null stays null), for rows
 * predating the origin column. Like the v39 backfill, the provenance source (`shared:<project>:`
 * / `promoted:<localRoot>`) wins over the destination store's location. */
export function stampOriginProjectForImport(
  host: Host,
  hippoRoot: string,
  entry: MemoryEntry,
): MemoryEntry {
  const whole = wholeText(entry);
  if (whole.originProject !== undefined) return whole;
  const fromSource = originFromSource(entry.source);
  return {
    ...whole,
    originProject: fromSource ?? fallbackOrigin(host, hippoRoot),
  };
}
