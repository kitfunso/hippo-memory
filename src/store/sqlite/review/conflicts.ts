// hippo.db's Conflicts group: listing and resolving the memory_conflicts rows.
import { ALL_TENANTS, DEFAULT_TENANT_ID, type TenantId } from '../../../base/util/tenant.js';
import { withWriteScope, type DatabaseSyncLike } from '../../../db/index.js';
import { insertRejectedValue } from './rejection.js';
import {
  normalizeValueForRejection,
  rowDigests,
  tombstoneDigest,
} from '../../../base/records/rejection-digest.js';
import { identityText } from '../../../base/util/same-text.js';
import { archiveRawMemory, markMirrorCleaned } from '../entries/raw-archive.js';
import {
  MEMORY_CONFLICT_COLUMNS,
  type MemoryConflictRow,
  parseJsonArray,
  rowToMemoryConflict,
} from '../runtime/rows.js';
import { scopeReadable } from '../runtime/rule-sql.js';
import { audit } from '../audit/audit-event.js';
import { syncChangedMirrors, purgeMirrorBestEffort } from '../folder-files/mirrors.js';
import { deferDueMirrors } from '../folder-files/due-mirrors.js';
import { readEntriesByIds } from '../entries/entry-reads.js';
import { chunked } from '../../../base/util/chunked.js';
import { ownScopeTouches } from '../../../base/scope/recall-scope.js';
import type { Handles, StoreFiles } from '../runtime/open.js';
import { deleteEntryCore } from '../entries/delete-and-batch.js';
import { keysetPage } from '../../../base/util/keyset.js';
import type { SqlFragment } from '../../../db/sql.js';
import { liveIn } from '../../../db/sql-predicates.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import type { DetectedConflict } from '../../../base/ports/store/consolidation.js';
import type {
  ConflictListQuery,
  ConflictMember,
  ConflictResolution,
  ConflictRow,
  ConflictRowPage,
  LoserFate,
  Conflicts,
} from '../../../base/ports/store/conflicts.js';
import type { RemovedRows } from '../../../base/ports/store/entry-writes.js';
import { openStore } from '../runtime/handles.js';
import { bound, type Bodies } from '../runtime/bound.js';
import { markLoser } from './forgotten.js';
import { READ_PAGE_ROWS } from '../../../base/util/pages.js';
import { handleSqlStamp, handleStamp } from '../runtime/handle-clock.js';
import { moveStatus } from '../runtime/status-transitions.js';
import type { MemoryEntry } from '../../../base/memory/entry.js';
import { parseMemoryId, type MemoryId } from '../../../base/memory/memory-id.js';

// The JOIN with both members' memories rows needs each conflict column qualified, or `id` would be
// ambiguous.
const CONFLICT_COLS_MC = MEMORY_CONFLICT_COLUMNS.split(', ')
  .map((c) => `mc.${c}`)
  .join(', ');

function canonicalConflictPair(aId: string, bId: string): { memoryAId: string; memoryBId: string } {
  return aId < bId ? { memoryAId: aId, memoryBId: bId } : { memoryAId: bId, memoryBId: aId };
}

// Each member's columns the api's conflict rules read, aliased per side so one JOIN carries both.
const MEMBER_COLS = ['id', 'scope', 'kind', 'superseded_by', 'origin_project'] as const;
const memberCols = (alias: string, side: string): string =>
  MEMBER_COLS.map((c) => `${alias}.${c} AS ${side}_${c}`).join(', ');
const CONFLICT_ROW_COLS = `${CONFLICT_COLS_MC}, ${memberCols('ma', 'a')}, ${memberCols('mb', 'b')}`;

// SAFETY: every read cast to this row selects CONFLICT_ROW_COLS; scripts/checks/check-row-casts.mjs proves
// it.
interface ConflictJoinRow extends MemoryConflictRow {
  a_id: string | null;
  a_scope: string | null;
  a_kind: string | null;
  a_superseded_by: string | null;
  a_origin_project: string | null;
  b_id: string | null;
  b_scope: string | null;
  b_kind: string | null;
  b_superseded_by: string | null;
  b_origin_project: string | null;
}

/** One member's joined columns, null when the left join found no row. */
function memberOf(r: ConflictJoinRow, side: 'a' | 'b'): ConflictMember | null {
  const kind = r[`${side}_kind`];
  if (r[`${side}_id`] === null || kind === null) return null;
  return {
    scope: r[`${side}_scope`],
    kind,
    supersededBy: r[`${side}_superseded_by`],
    originProject: r[`${side}_origin_project`],
  };
}

const toConflictRow = (r: ConflictJoinRow): ConflictRow => ({
  conflict: rowToMemoryConflict(r),
  a: memberOf(r, 'a'),
  b: memberOf(r, 'b'),
});

/** A conflict read's SELECT with its WHERE. With a tenant both members must be in it, so no
 * cross-tenant or stale pair surfaces; with none, every conflict comes back with whichever
 * members still exist. */
function conflictSelect(tenantId: TenantId, filters: readonly SqlFragment[]): SqlFragment {
  const join = tenantId === ALL_TENANTS ? 'LEFT JOIN' : 'JOIN';
  const where: SqlFragment[] =
    tenantId === ALL_TENANTS
      ? [...filters]
      : [
          { sql: 'ma.tenant_id = ? AND mb.tenant_id = ?', params: [tenantId, tenantId] },
          ...filters,
        ];
  return {
    sql:
      `SELECT ${CONFLICT_ROW_COLS} FROM memory_conflicts mc ${join} memories ma ON ma.id = mc.memory_a_id ` +
      `${join} memories mb ON mb.id = mc.memory_b_id` +
      (where.length > 0 ? ` WHERE ${where.map((f) => f.sql).join(' AND ')}` : ''),
    params: where.flatMap((f) => f.params),
  };
}

// An open pair with a side forgotten or replaced has nothing left to settle. The id tests come
// first: under the LEFT JOIN liveIn is true for a missing row.
const BOTH_LIVE = `ma.id IS NOT NULL AND mb.id IS NOT NULL AND ${liveIn('ma.')} AND ${liveIn('mb.')}`;

/** One page of conflicts, newest change first, each with both members' columns from the same
 * JOIN. */
export function conflictPage(
  db: DatabaseSyncLike,
  { tenantId, status, limit, after }: ConflictListQuery,
): ConflictRowPage {
  const filters: SqlFragment[] = [];
  if (status !== '*') filters.push({ sql: 'mc.status = ?', params: [status] });
  if (status === 'open') filters.push({ sql: BOTH_LIVE, params: [] });
  if (after) {
    filters.push({ sql: '(mc.updated_at, mc.id) < (?, ?)', params: [after.key, after.id] });
  }
  const select = conflictSelect(tenantId, filters);
  const rows = cachedStatement(
    db,
    `${select.sql} ORDER BY mc.updated_at DESC, mc.id DESC LIMIT ?`,
  ).all(...select.params, limit + 1) as ConflictJoinRow[];
  const page = keysetPage(rows, limit, (row) => ({ key: row.updated_at, id: row.id }));
  return { rows: page.rows.map(toConflictRow), next: page.next };
}

/** Conflict `conflictId`, any status, when both its members are in `tenantId`. */
function conflictById(
  db: DatabaseSyncLike,
  tenantId: string,
  conflictId: number,
): ConflictRow | null {
  const select = conflictSelect(tenantId, [{ sql: 'mc.id = ?', params: [conflictId] }]);
  const row = cachedStatement(db, select.sql).get(...select.params) as ConflictJoinRow | undefined;
  return row ? toConflictRow(row) : null;
}

// The tenanted open set: both members in the tenant and live.
const OPEN_IN_TENANT = `FROM memory_conflicts mc
  JOIN memories ma ON ma.id = mc.memory_a_id
  JOIN memories mb ON mb.id = mc.memory_b_id
  WHERE mc.status = 'open' AND ma.tenant_id = ? AND mb.tenant_id = ? AND ${BOTH_LIVE}`;

/** The tenant's open conflicts, on a handle the caller holds, so it can share a snapshot with other
 * reads; with a readableScopes list, only those with both members readable. */
export function countOpenConflicts(
  db: DatabaseSyncLike,
  tenantId: string,
  readable?: string,
): number {
  const both =
    readable === undefined
      ? ''
      : ` AND ${scopeReadable('ma.scope')} AND ${scopeReadable('mb.scope')}`;
  const lists = readable === undefined ? [] : [readable, readable];
  // SAFETY: an aggregate with no GROUP BY always answers one row.
  const row = cachedStatement(db, `SELECT COUNT(*) AS n ${OPEN_IN_TENANT}${both}`).get(
    tenantId,
    tenantId,
    ...lists,
  ) as {
    n: number | bigint;
  };
  return Number(row.n);
}

/** The tenant's open conflicts naming `memoryId`, newest change first, each with both members'
 * columns. */
export function openConflictsNaming(
  db: DatabaseSyncLike,
  tenantId: string,
  memoryId: MemoryId,
): ConflictRow[] {
  const select = conflictSelect(tenantId, [
    { sql: `mc.status = 'open'`, params: [] },
    { sql: '(mc.memory_a_id = ? OR mc.memory_b_id = ?)', params: [memoryId, memoryId] },
  ]);
  const rows = cachedStatement(db, `${select.sql} ORDER BY mc.updated_at DESC, mc.id DESC`).all(
    ...select.params,
  ) as ConflictJoinRow[];
  return rows.map(toConflictRow);
}

type SameTenant = (a: string, b: string) => boolean;

/** Returns how many conflicts it opened; one that was open already, or that a person closed, is
 * not among them. */
export function replaceDetectedConflicts(
  db: DatabaseSyncLike,
  files: StoreFiles,
  detected: Array<DetectedConflict>,
  detectedAt: string = handleStamp(db),
): number {
  const { opened, changedIds } = writeConflictRefresh(
    db,
    readConflictRefresh(db, detected),
    detected,
    detectedAt,
  );
  const changed = [...readEntriesByIds(db, changedIds, ALL_TENANTS).values()];
  syncChangedMirrors(files, db, changed, detectedAt);
  return opened;
}

/** The tenant of every memory the refresh can compare, and each stored conflicts_with_json other
 * than '[]', read before the refresh takes the write lock. */
interface ConflictRefreshReads {
  sameTenant: SameTenant;
  storedRefs: ReadonlyMap<string, string | null>;
}

/** The refresh's reads, kept out of the write lock; only rows holding refs, in an open conflict
 * or in `detected` are loaded, not the whole table. */
function readConflictRefresh(
  db: DatabaseSyncLike,
  detected: readonly DetectedConflict[],
): ConflictRefreshReads {
  // Tenant guard: a conflict is meaningful only within one tenant, so cross-tenant pairs are
  // skipped on insert and on rebuild, and a stale cross-tenant row can neither persist nor leak a
  // foreign id.
  const tenantById = new Map<string, string>();
  const storedRefs = new Map<string, string | null>();
  // A UNION, not one OR: SQLite plans that OR as a scan of every memory, while each arm here reads
  // an index.
  const rows = cachedStatement(
    db,
    `
    SELECT id, tenant_id, conflicts_with_json FROM memories WHERE conflicts_with_json != '[]'
    UNION
    SELECT id, tenant_id, conflicts_with_json FROM memories
    WHERE id IN (SELECT memory_a_id FROM memory_conflicts WHERE status = 'open')
      OR id IN (SELECT memory_b_id FROM memory_conflicts WHERE status = 'open')
  `,
  ).all() as Array<{ id: string; tenant_id: string; conflicts_with_json: string | null }>;
  for (const r of rows) {
    tenantById.set(r.id, r.tenant_id);
    if (r.conflicts_with_json !== '[]') storedRefs.set(r.id, r.conflicts_with_json);
  }
  const given = [...new Set(detected.flatMap((c) => [c.memoryAId, c.memoryBId]))].filter(
    (id) => !tenantById.has(id),
  );
  for (const ids of chunked(given)) {
    const found = cachedStatement(
      db,
      `SELECT id, tenant_id FROM memories WHERE id IN (SELECT value FROM json_each(?))`,
    ).all(JSON.stringify(ids)) as Array<{
      id: string;
      tenant_id: string;
    }>;
    for (const r of found) tenantById.set(r.id, r.tenant_id);
  }
  const sameTenant = (a: string, b: string): boolean => {
    const ta = tenantById.get(a);
    const tb = tenantById.get(b);
    return ta !== undefined && tb !== undefined && ta === tb;
  };
  return { sameTenant, storedRefs };
}

/** Under the write lock: the memory_conflicts rows, then each memory whose refs change; returns
 * how many conflicts it opened and the ids it rewrote. */
function writeConflictRefresh(
  db: DatabaseSyncLike,
  reads: ConflictRefreshReads,
  detected: readonly DetectedConflict[],
  detectedAt: string,
): { opened: number; changedIds: string[] } {
  const canonicalDetected = detected.map((conflict) => ({
    ...canonicalConflictPair(conflict.memoryAId, conflict.memoryBId),
    reason: conflict.reason,
    score: conflict.score,
  }));
  return withWriteScope(db, 'replace_conflicts', () => {
    resolveStaleOpenConflicts(db, canonicalDetected, reads.sameTenant, detectedAt);
    cachedStatement(db, MARK_AUDITED_ANSWERS).run();
    // The upsert only ever opens rows, so the growth is what it opened.
    const before = openConflictCount(db);
    upsertDetectedConflicts(db, canonicalDetected, reads.sameTenant, detectedAt);
    const opened = openConflictCount(db) - before;
    return { opened, changedIds: rebuildConflictsWithJson(db, reads) };
  });
}

function openConflictCount(db: DatabaseSyncLike): number {
  const row = cachedStatement(
    db,
    `SELECT COUNT(*) AS n FROM memory_conflicts WHERE status = 'open'`,
  ).get() as { n: number };
  return row.n;
}

function resolveStaleOpenConflicts(
  db: DatabaseSyncLike,
  canonicalDetected: DetectedConflict[],
  sameTenant: SameTenant,
  detectedAt: string,
): void {
  const detectedKeys = new Set(
    canonicalDetected.map((conflict) => `${conflict.memoryAId}::${conflict.memoryBId}`),
  );

  let after = 0;
  for (;;) {
    // SAFETY: id is the keyset cursor; the two member ids decide whether the row is stale.
    const page = cachedStatement(
      db,
      `SELECT id, memory_a_id, memory_b_id FROM memory_conflicts WHERE status = 'open' AND id > ? ORDER BY id LIMIT ?`,
    ).all(after, READ_PAGE_ROWS) as Array<{ id: number; memory_a_id: string; memory_b_id: string }>;
    // Auto-resolve any open cross-tenant row: the insert loop and refMap rebuild skip those pairs,
    // so re-detected ones would linger as 'open'.
    const resolved = page.filter(
      (row) =>
        !detectedKeys.has(`${row.memory_a_id}::${row.memory_b_id}`) ||
        !sameTenant(row.memory_a_id, row.memory_b_id),
    );
    if (resolved.length > 0) {
      moveStatus(db, 'conflictStale', {
        tenantId: ALL_TENANTS,
        ids: resolved.map((row) => row.id),
        to: 'resolved',
        set: { updated_at: detectedAt },
      });
    }
    if (page.length < READ_PAGE_ROWS) return;
    after = page[page.length - 1].id;
  }
}

// Ends the reason of a row that resolve closed, which sleep must not reopen; a row sleep closed
// itself has no mark and opens again when the pair is found.
const ANSWERED_MARK = ' (resolved by hand)';

// An older hippo closed a row by hand with no mark, so its audit row is the one sign of the answer.
const MARK_AUDITED_ANSWERS =
  `UPDATE memory_conflicts SET reason = reason || '${ANSWERED_MARK}' ` +
  `WHERE status = 'resolved' AND reason NOT LIKE '%${ANSWERED_MARK}' AND id IN (` +
  `SELECT json_extract(metadata_json, '$.conflictId') FROM audit_log ` +
  `WHERE op = 'conflict_resolve' AND json_valid(metadata_json))`;

function upsertDetectedConflicts(
  db: DatabaseSyncLike,
  canonicalDetected: DetectedConflict[],
  sameTenant: SameTenant,
  detectedAt: string,
): void {
  const upsert = cachedStatement(
    db,
    `
    INSERT INTO memory_conflicts(memory_a_id, memory_b_id, reason, score, status, detected_at, updated_at)
    VALUES (?, ?, ?, ?, 'open', ?, ?)
    ON CONFLICT(memory_a_id, memory_b_id) DO UPDATE SET
      reason = excluded.reason,
      score = excluded.score,
      status = 'open',
      updated_at = excluded.updated_at
    WHERE memory_conflicts.reason NOT LIKE '%${ANSWERED_MARK}'
  `,
  );
  for (const conflict of canonicalDetected) {
    // Skip cross-tenant pairs — never persist a conflict spanning tenants.
    if (!sameTenant(conflict.memoryAId, conflict.memoryBId)) continue;
    upsert.run(
      conflict.memoryAId,
      conflict.memoryBId,
      conflict.reason,
      conflict.score,
      detectedAt,
      detectedAt,
    );
  }
}

/** Rewrites only the rows whose conflicts_with_json changes, and returns their ids. */
function rebuildConflictsWithJson(
  db: DatabaseSyncLike,
  { sameTenant, storedRefs }: ConflictRefreshReads,
): string[] {
  const openConflicts = cachedStatement(
    db,
    `SELECT memory_a_id, memory_b_id FROM memory_conflicts WHERE status = 'open'`,
  ).all() as Array<{ memory_a_id: string; memory_b_id: string }>;

  const refMap = new Map<string, Set<string>>();
  for (const row of openConflicts) {
    // Skip cross-tenant pairs so a stale row never seeds a foreign id into conflicts_with_json.
    if (!sameTenant(row.memory_a_id, row.memory_b_id)) continue;
    if (!refMap.has(row.memory_a_id)) refMap.set(row.memory_a_id, new Set());
    if (!refMap.has(row.memory_b_id)) refMap.set(row.memory_b_id, new Set());
    refMap.get(row.memory_a_id)!.add(row.memory_b_id);
    refMap.get(row.memory_b_id)!.add(row.memory_a_id);
  }

  // Only a row holding refs, or due some, can change. Compare-and-set, so a writer since the read
  // keeps its value and the next sleep redoes the row.
  const update = cachedStatement(
    db,
    `UPDATE memories SET conflicts_with_json = ?, updated_at = ? ` +
      `WHERE id = ? AND conflicts_with_json IS ?`,
  );
  const stamp = handleSqlStamp(db);
  const changedIds: string[] = [];
  for (const id of new Set([...storedRefs.keys(), ...refMap.keys()])) {
    const stored = storedRefs.has(id) ? (storedRefs.get(id) ?? null) : '[]';
    const refsJson = JSON.stringify(Array.from(refMap.get(id) ?? []).sort());
    if (stored === refsJson) continue;
    if (Number(update.run(refsJson, stamp, id, stored).changes ?? 0) > 0) changedIds.push(id);
  }
  return changedIds;
}

/** Metadata shape of the `conflict_resolve` audit row; rejectedDigest is set only when the
 * loser's value was also tombstoned. */
interface ConflictResolveMeta {
  conflictId: number;
  keepId: string;
  loserId: string;
  disposition: string;
  rejected: boolean;
  removedIds: string[];
  rejectedDigest?: string;
}

// A side still in the tenant and still holding the scope the api decided on.
const SIDE_HOLDS = 'EXISTS (SELECT 1 FROM memories WHERE id = ? AND tenant_id = ? AND scope IS ?)';

/**
 * Marks the conflict resolved while it is open, names this pair and each side holds its scope;
 * false writes nothing.
 */
function claimConflict(
  db: DatabaseSyncLike,
  tenantId: string,
  resolution: ConflictResolution,
): boolean {
  const { conflictId, keep, loser } = resolution;
  const pair = [keep.id, loser.id, loser.id, keep.id];
  const sides = [keep.id, tenantId, keep.scope, loser.id, tenantId, loser.scope];
  const claimed = cachedStatement(
    db,
    `UPDATE memory_conflicts SET status = 'resolved', reason = reason || '${ANSWERED_MARK}', updated_at = ? ` +
      `WHERE id = ? AND status = 'open' AND ` +
      `((memory_a_id = ? AND memory_b_id = ?) OR (memory_a_id = ? AND memory_b_id = ?)) AND ${SIDE_HOLDS} AND ` +
      `${SIDE_HOLDS}`,
  ).run(resolution.at, conflictId, ...pair, ...sides);
  return Number(claimed.changes ?? 0) > 0;
}

/** Keeps `keep` and weakens, removes or rejects `loser` as the api decided, with one
 * `conflict_resolve` audit row, and answers the rows that went; null when another resolver got
 * there first or a side moved since the api read it. */
function resolveConflict(
  db: DatabaseSyncLike,
  files: StoreFiles,
  tenantId: string,
  resolution: ConflictResolution,
): RemovedRows | null {
  const removal = withWriteScope(db, 'resolve_conflict', () => {
    if (!claimConflict(db, tenantId, resolution)) return null;
    const { fate } = resolution;
    const out =
      fate.kind === 'weaken'
        ? weakenConflictLoser(db, tenantId, resolution.loser.id, fate)
        : removeConflictLoser(db, tenantId, resolution);
    stripConflictRefs(db, tenantId, resolution, out.loserRemoved);
    auditConflictResolve(db, tenantId, resolution, out);
    return { ...out, marked: markLoser(db, tenantId, resolution.loser.id, out) };
  });
  if (removal === null) return null;
  const { keep, loser } = resolution;
  const changed = [...readEntriesByIds(db, [keep.id, loser.id], tenantId).values()];
  syncChangedMirrors(files, db, changed, resolution.at);
  if (removal.loserRemoved) {
    purgeRemovedLoserMirrors(files.hippoRoot, db, loser.id, removal);
    deferDueMirrors(files);
  }
  const { whole, alongside, marked } = removal;
  return { whole, alongside, ...(marked && { marked }) };
}

/** What removing the loser did; drives the conflicts_with_json skip, the audit row and the
 * mirror purge. */
interface LoserRemoval {
  loserRemoved: boolean;
  loserWasRaw: boolean;
  rejectedDigest: string | undefined;
  extraRemovedIds: string[];
  extraRemovedRawIds: string[];
  readonly whole: MemoryEntry[];
  readonly alongside: MemoryEntry[];
}

// SAFETY: every read cast to this row selects all its keys; scripts/checks/check-row-casts.mjs proves it.
interface LoserRow {
  kind: string;
  content: string;
  lead_in: string | null;
  tenant_id: string;
}

function emptyRemoval(): LoserRemoval {
  return {
    loserRemoved: false,
    loserWasRaw: false,
    rejectedDigest: undefined,
    extraRemovedIds: [],
    extraRemovedRawIds: [],
    whole: [],
    alongside: [],
  };
}

type WeakenFate = Extract<LoserFate, { kind: 'weaken' }>;

function weakenConflictLoser(
  db: DatabaseSyncLike,
  tenantId: string,
  loserId: string,
  fate: WeakenFate,
): LoserRemoval {
  cachedStatement(
    db,
    `UPDATE memories SET half_life_days = MAX(?, half_life_days * ?), updated_at = ? ` +
      `WHERE id = ? AND tenant_id = ?`,
  ).run(fate.minHalfLifeDays, fate.halfLifeFactor, handleSqlStamp(db), loserId, tenantId);
  return emptyRemoval();
}

function removeConflictLoser(
  db: DatabaseSyncLike,
  tenantId: string,
  r: ConflictResolution,
): LoserRemoval {
  // Removal is kind-aware: a bare DELETE on a raw loser fires the append-only trigger, so use the
  // same helpers as the reject verb.
  const removal = emptyRemoval();
  const loserId = r.loser.id;
  const loserRow = cachedStatement(
    db,
    `SELECT kind, content, lead_in, tenant_id FROM memories WHERE id = ? AND tenant_id = ?`,
  ).get(loserId, tenantId) as LoserRow | undefined;
  // The claim in this transaction saw the row, so it is there.
  if (!loserRow) return removal;
  if (r.fate.kind === 'reject') {
    removal.rejectedDigest = tombstoneLoserValue(db, {
      r,
      ownScope: r.fate.ownScope,
      loserRow,
      removal,
    });
  }
  removeOne(db, r, { id: loserId, kind: loserRow.kind, tenantId }, removal);
  removal.loserWasRaw = loserRow.kind === 'raw';
  removal.loserRemoved = true;
  return removal;
}

/** Removes one row of the losing side with what hippo made from it; the kept side stays. */
function removeOne(
  db: DatabaseSyncLike,
  { reason, actor, keep, fate }: ConflictResolution,
  { id, kind, tenantId }: { id: string; kind: string; tenantId: string },
  { whole, alongside }: LoserRemoval,
): void {
  whole.push(...readEntriesByIds(db, [id], tenantId).values());
  const ownScope = fate.kind === 'weaken' ? null : fate.ownScope;
  const removal = { keepId: keep.id, ownScope, alongside };
  if (kind === 'raw') archiveRawMemory(db, id, { ...removal, reason, who: actor });
  else deleteEntryCore(db, id, tenantId, { ...removal, actor, suppressForgetAudit: true });
}

function recordRejectedLoserValue(
  db: DatabaseSyncLike,
  r: ConflictResolution,
  loserRow: LoserRow,
  digest: string,
): void {
  insertRejectedValue(db, {
    tenantId: loserRow.tenant_id ?? DEFAULT_TENANT_ID,
    digest,
    reason: r.reason,
    rejectedBy: r.actor,
    rejectedAt: r.at,
    sourceMemoryId: r.loser.id,
    normalizedChars: normalizeValueForRejection(
      identityText({ content: loserRow.content, leadIn: loserRow.lead_in }),
    ).length,
  });
}

/** A loser whose value is rejected: its row, the scope its duplicates are swept in, and the
 * removal they go into. */
interface RejectedLoser {
  readonly r: ConflictResolution;
  readonly ownScope: string | null;
  readonly loserRow: LoserRow;
  readonly removal: LoserRemoval;
}

/** Removes the live same-tenant rows `ownScope` may touch whose digest matches the rejected
 * value into `removal`; `keep` is spared. */
function removeDuplicatesOfRejectedValue(
  db: DatabaseSyncLike,
  { r, ownScope, loserRow, removal }: RejectedLoser,
  rejectedDigest: string,
): void {
  // Every live same-tenant row holding the value goes, as `hippo reject` does; `keep` stays because
  // the human chose it.
  const loserTenantId = loserRow.tenant_id ?? DEFAULT_TENANT_ID;
  // SHORTCUT: streams the tenant to hold only the matches; a stored digest column with a
  // (tenant_id, digest) index would read just those.
  const dupRows = cachedStatement(
    db,
    `SELECT id, kind, content, lead_in, scope FROM memories WHERE tenant_id = ? AND id != ? AND id != ?`,
  ).iterate(loserTenantId, r.loser.id, r.keep.id) as Iterable<{
    id: string;
    kind: string;
    content: string;
    lead_in: string | null;
    scope: string | null;
  }>;
  const dups: Array<{ id: string; kind: string }> = [];
  for (const dup of dupRows) {
    const held = rowDigests({ content: dup.content, leadIn: dup.lead_in }).includes(rejectedDigest);
    if (!held || !ownScopeTouches(ownScope, dup.scope)) continue;
    dups.push({ id: dup.id, kind: dup.kind });
  }
  // Removed after the read ends, since deleting rows under an open cursor can skip or repeat rows.
  for (const dup of dups) {
    removeOne(db, r, { ...dup, tenantId: loserTenantId }, removal);
    if (dup.kind === 'raw') removal.extraRemovedRawIds.push(dup.id);
    removal.extraRemovedIds.push(dup.id);
  }
}

/** Tombstones the loser's digest and removes its same-tenant duplicates into `removal`; returns
 * the digest. */
function tombstoneLoserValue(db: DatabaseSyncLike, loser: RejectedLoser): string {
  const { content, lead_in: leadIn } = loser.loserRow;
  const rejectedDigest = tombstoneDigest({ content, leadIn });
  recordRejectedLoserValue(db, loser.r, loser.loserRow, rejectedDigest);
  removeDuplicatesOfRejectedValue(db, loser, rejectedDigest);
  return rejectedDigest;
}

/** A tenant's row `id` and the conflict id `ref` it drops. */
interface DropConflictRefOptions {
  readonly tenantId: string;
  readonly id: string;
  readonly ref: string;
}

/** Drops `ref` from row `id`'s conflicts_with_json, when the row is in the tenant. */
function dropConflictRef(
  db: DatabaseSyncLike,
  { tenantId, id, ref }: DropConflictRefOptions,
): void {
  const row = cachedStatement(
    db,
    `SELECT conflicts_with_json FROM memories WHERE id = ? AND tenant_id = ?`,
  ).get(id, tenantId) as { conflicts_with_json: string } | undefined;
  if (!row) return;
  const refs = parseJsonArray(row.conflicts_with_json, {
    table: 'memories',
    id,
    column: 'conflicts_with_json',
  });
  cachedStatement(
    db,
    `UPDATE memories SET conflicts_with_json = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`,
  ).run(JSON.stringify(refs.filter((r: string) => r !== ref)), handleSqlStamp(db), id, tenantId);
}

function stripConflictRefs(
  db: DatabaseSyncLike,
  tenantId: string,
  r: ConflictResolution,
  loserRemoved: boolean,
): void {
  dropConflictRef(db, { tenantId, id: r.keep.id, ref: r.loser.id });
  if (!loserRemoved) dropConflictRef(db, { tenantId, id: r.loser.id, ref: r.keep.id });
}

function auditConflictResolve(
  db: DatabaseSyncLike,
  tenantId: string,
  r: ConflictResolution,
  removal: LoserRemoval,
): void {
  const { loserRemoved, loserWasRaw, rejectedDigest, extraRemovedIds } = removal;
  // Every path (weaken, forget, reject) lands exactly one conflict_resolve audit row.
  const conflictResolveMeta: ConflictResolveMeta = {
    conflictId: r.conflictId,
    keepId: r.keep.id,
    loserId: r.loser.id,
    disposition: loserRemoved ? (loserWasRaw ? 'archived_raw' : 'deleted') : 'weakened',
    rejected: r.fate.kind === 'reject',
    // Every row this call removed, not just loserId, so the duplicate sweep (extraRemovedIds) is
    // audited too.
    removedIds: loserRemoved ? [r.loser.id, ...extraRemovedIds] : [],
  };
  // Assigned only when present so the serialized audit payload keeps omitting the key, exactly as
  // the pre-migration object literal did.
  if (rejectedDigest !== undefined) conflictResolveMeta.rejectedDigest = rejectedDigest;
  if (!loserRemoved) audit(db, 'remember', { tenantId, actor: r.actor, targetId: r.loser.id });
  // ConflictResolveMeta needs a spread because audit expects an index signature.
  audit(db, 'conflict_resolve', {
    targetId: r.keep.id,
    metadata: { ...conflictResolveMeta },
    actor: r.actor,
    tenantId,
  });
}

function purgeRemovedLoserMirrors(
  hippoRoot: string,
  db: DatabaseSyncLike,
  loserId: string,
  removal: LoserRemoval,
): void {
  // Mirror purge and reaper stamp for EVERY removed loser (loserId and each extraRemovedIds
  // duplicate), post-commit like the reject verb. A non-raw mirror has no reaper, so skipping the
  // purge would orphan it forever.
  for (const removedId of [loserId, ...removal.extraRemovedIds]) {
    const isRaw =
      removedId === loserId ? removal.loserWasRaw : removal.extraRemovedRawIds.includes(removedId);
    // purgeMirrorBestEffort retries once, then reports the explicit leftover paths for non-raw ids,
    // which the cleanupArchivedMirrors reaper never scans.
    const purge = { id: removedId, isRaw, logPrefix: 'resolveConflict' };
    const mirrorOk = purgeMirrorBestEffort(hippoRoot, purge);
    if (mirrorOk && isRaw) markMirrorCleaned(db, parseMemoryId(removedId), handleStamp(db));
  }
}

/** The conflict and loser ids every conflict_resolve audit row names. */
export function conflictResolveAudits(
  db: DatabaseSyncLike,
): Array<{ conflictId: number; loserId: string }> {
  // SAFETY: every conflict_resolve audit row's metadata holds both ids (ConflictResolveMeta above).
  return cachedStatement(
    db,
    `SELECT json_extract(metadata_json, '$.conflictId') ` +
      `AS conflictId, json_extract(metadata_json, '$.loserId') AS loserId ` +
      `FROM audit_log WHERE op = 'conflict_resolve'`,
  ).all() as { conflictId: number; loserId: string }[];
}

/** Every resolved conflict with both sides. */
export function resolvedConflicts(
  db: DatabaseSyncLike,
): Array<{ id: number; memory_a_id: string; memory_b_id: string }> {
  return cachedStatement(
    db,
    `SELECT id, memory_a_id, memory_b_id FROM memory_conflicts WHERE status = 'resolved'`,
  ).all() as {
    id: number;
    memory_a_id: string;
    memory_b_id: string;
  }[];
}

const conflictsBodies: Bodies<Pick<Conflicts, 'list' | 'get'>> = {
  list: conflictPage,
  get: conflictById,
};

export function sqliteConflicts({ on, files }: Handles): Conflicts {
  return {
    ...bound(on, conflictsBodies, openStore),
    ...bound<Pick<Conflicts, 'resolve' | 'resolveNaming'>>(
      on,
      {
        resolve: (db, ...args) => resolveConflict(db, files, ...args) !== null,
        resolveNaming: (db, ...args) => resolveConflict(db, files, ...args),
      },
      openStore,
    ),
  };
}
