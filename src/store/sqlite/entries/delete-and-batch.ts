import { DEFAULT_TENANT_ID } from '../../../base/util/tenant.js';
import { DAG_LEVEL, type MemoryEntry } from '../../../base/memory/entry.js';
import { sameSharedText, serializeEntry } from '../../../base/memory/markdown.js';
import { RawAppendOnlyError } from '../../../base/errors/raw-append-only.js';
import { AUTO_DELETABLE } from '../runtime/rule-sql.js';
import type { SqlFragment } from '../../../db/sql.js';
import { withWriteScope, type DatabaseSyncLike } from '../../../db/index.js';
import { introducesContent, rejectedValues } from '../review/rejection.js';
import { rowDigests } from '../../../base/records/rejection-digest.js';
import type { RejectedValueRow } from '../../../base/ports/store/rejections.js';
import {
  markSummaryDirtyInTx,
  unlinkChildrenInTx,
  unlinkDormantChildrenInTx,
  idsByTenant,
} from './summary-dirty.js';
import {
  twinHandover,
  removeDerivedRows,
  withoutLostMerges,
  type RowRemoval,
} from './merge-sources.js';
import { insertDormantRow } from '../dormant/dormant-rows.js';
import { log } from '../../../base/util/log.js';
import { MEMORY_SELECT_COLUMNS, type MemoryRow, rowToEntry } from '../runtime/rows.js';
import { audit } from '../audit/audit-event.js';
import { refusalAudit } from '../../rules/audit-rows.js';
import { deleteFtsRow, replaceFtsRows, stampOriginProject, upsertMemoryRow } from './entry-row.js';
import { purgeMirrorBestEffort, writeRowMirrors } from '../folder-files/mirrors.js';
import type { StoreFiles } from '../runtime/open.js';
import { clock, type WriteBudget } from '../../../base/util/write-budget.js';
import { noteFailedUnit } from '../../../base/errors/failed-unit.js';
import { chunked, ID_CHUNK } from '../../../base/util/chunked.js';
import { placeholders } from '../../../db/sql.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { handleSqlStamp } from '../runtime/handle-clock.js';
import { deleteMemoryOnlyGraphRows } from '../graph/graph-writes.js';
import { CLI_ACTOR } from '../../../base/scope/actor.js';
import type {
  FlushComponent,
  LoadedRows,
  DormantMove,
  StrengthRefresh,
} from '../../../base/ports/store/consolidation.js';

/** Tables whose rows keep a first-class object's backing memory in `memory_id` (ON DELETE SET
 * NULL). */
export const MEMORY_BACKED_TABLES = [
  'predictions',
  'decisions',
  'incidents',
  'processes',
  'policies',
  'skills',
  'project_briefs',
  'customer_notes',
] as const;

/** Deleting a memory that backs an object nulls the object's link, and no restore can repair it,
 * so no automatic pass may. */
export const AUTOMATIC_DELETE: SqlFragment = {
  sql: `${AUTO_DELETABLE.sql}${MEMORY_BACKED_TABLES.map(
    (t) => ` AND NOT EXISTS (SELECT 1 FROM ${t} WHERE ${t}.memory_id = memories.id)`,
  ).join('')}`,
  params: AUTO_DELETABLE.params,
};

/** The ids among `ids` that back a first-class object, one statement per chunk, for passes that
 * plan deletes before making them. */
export function memoriesBackingAmong(db: DatabaseSyncLike, ids: readonly string[]): Set<string> {
  const backed = new Set<string>();
  if (ids.length === 0) return backed;
  const tables = backingTables(db);
  // The NOT NULL term lets each table's partial memory_id index answer the IN.
  const sql = tables
    .map(
      (t) =>
        `SELECT memory_id FROM ${t} WHERE memory_id IS NOT NULL AND memory_id IN (SELECT value FROM json_each(?))`,
    )
    .join(' UNION ');
  for (const chunk of chunked([...new Set(ids)])) {
    const list = JSON.stringify(chunk);
    // SAFETY: every arm selects memory_id under IS NOT NULL.
    const rows = cachedStatement(db, sql).all(...tables.map(() => list)) as Array<{
      memory_id: string;
    }>;
    for (const row of rows) backed.add(row.memory_id);
  }
  return backed;
}

// Quality repair opens an older schema unmigrated, which can lack some of the tables.
function backingTables(db: DatabaseSyncLike): string[] {
  const rows = cachedStatement(
    db,
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders(MEMORY_BACKED_TABLES.length)})`,
  ).all(...MEMORY_BACKED_TABLES) as Array<{ name: string }>;
  const present = new Set(rows.map((row) => row.name));
  return MEMORY_BACKED_TABLES.filter((table) => present.has(table));
}

// The abort text of trg_memories_raw_append_only (migration v14), the one place src matches it.
const RAW_TRIGGER_TEXT = 'raw is append-only';

function isRawTriggerAbort(cause: unknown): cause is Error {
  return cause instanceof Error && cause.message.includes(RAW_TRIGGER_TEXT);
}

/** Runs the DELETE and returns the rows it removed; the raw-row trigger's abort becomes
 * RawAppendOnlyError. */
function deleteMemoryRow(db: DatabaseSyncLike, sql: string, params: SqlFragment['params']): number {
  try {
    return Number(cachedStatement(db, sql).run(...params).changes ?? 0);
  } catch (cause) {
    throw isRawTriggerAbort(cause) ? new RawAppendOnlyError(cause) : cause;
  }
}

/** The delete core inside a caller's transaction; mirrors are written after the commit. A caller
 * with its own audit row sets `suppressForgetAudit`. Null when the tenant holds no such row or
 * `automatic` refused it. */
export function deleteEntryCore(
  db: DatabaseSyncLike,
  id: string,
  tenantId: string,
  opts?: DeleteOptions & RowRemoval,
): { tenantId: string; dagParentId: string | null } | null {
  if (!opts?.automatic && !opts?.derivedDone) {
    removeDerivedRows(db, { ...opts, tenantId, ids: [id], actor: opts?.actor ?? CLI_ACTOR });
  }
  const row = cachedStatement(
    db,
    `SELECT ${DELETE_TARGET_COLUMNS} FROM memories WHERE id = ? AND tenant_id = ?`,
  ).get(id, tenantId) as DeleteTarget | undefined;
  const gone = row?.id ? deleteTargetRow(db, row, opts) : null;
  if (gone && !opts?.derivedDone) deleteFtsRow(db, id);
  return gone;
}

interface DeleteOptions {
  readonly actor?: string;
  readonly suppressForgetAudit?: boolean;
  readonly reason?: string;
  readonly automatic?: boolean;
}

// SAFETY: every read cast to this row selects DELETE_TARGET_COLUMNS; scripts/checks/check-row-casts.mjs
// proves it.
interface DeleteTarget {
  id: string;
  tenant_id: string;
  dag_parent_id?: string | null;
  dag_level?: number | null;
}
const DELETE_TARGET_COLUMNS = 'id, tenant_id, dag_parent_id, dag_level';

/** Leaves the full-text row to the caller, which may delete many in one scan. */
function deleteTargetRow(
  db: DatabaseSyncLike,
  row: DeleteTarget,
  opts?: DeleteOptions & Pick<RowRemoval, 'derivedDone'>,
): { tenantId: string; dagParentId: string | null } | null {
  const { id, tenant_id: tenantId } = row;
  const guard = opts?.automatic ? AUTOMATIC_DELETE : null;
  // The tenant is in the WHERE so the DELETE itself cannot reach a row the read did not.
  const where = `id = ? AND tenant_id = ?${guard ? ` AND ${guard.sql}` : ''}`;
  const params = [id, tenantId, ...(guard?.params ?? [])];
  // The same WHERE in the same transaction: the graph rows go exactly when the memory does.
  deleteMemoryOnlyGraphRows(db, { sql: `SELECT id FROM memories WHERE ${where}`, params });
  if (deleteMemoryRow(db, `DELETE FROM memories WHERE ${where}`, params) === 0) return null;
  unlinkChildrenInTx(db, tenantId, [id]);
  const isSummary = (row.dag_level ?? 0) >= DAG_LEVEL.topic;
  if (isSummary && !opts?.derivedDone) unlinkDormantChildrenInTx(db, tenantId, [id]);
  if (!opts?.suppressForgetAudit) {
    audit(db, 'forget', {
      targetId: id,
      metadata: opts?.reason ? { reason: opts.reason } : undefined,
      actor: opts?.actor ?? CLI_ACTOR,
      tenantId,
    });
  }
  // Forgetting a child of a summary marks the parent dirty. Not atomic with the DELETE, but
  // markSummaryDirtyInTx is idempotent, so the next child mutation re-marks the parent if this
  // fails.
  if (row.dag_parent_id) {
    const actor = opts?.actor ?? CLI_ACTOR;
    markSummaryDirtyInTx(db, { summaryId: row.dag_parent_id, tenantId, actor });
  }
  return { tenantId, dagParentId: row.dag_parent_id ?? null };
}

/** A host-wide pass, one transaction per chunk, each row under its own tenant; `true` where a row
 * went, once per id. A twin's facts, marks and tags pass to the row that stays. */
export function deleteEntriesInBatches(
  db: DatabaseSyncLike,
  { hippoRoot }: StoreFiles,
  targets: readonly { id: string; reason: string; twinId?: string }[],
  opts: { actor?: string; automatic?: boolean },
): boolean[] {
  const gone = new Set<string>();
  for (const chunk of chunked(targets)) {
    const deleted = withWriteScope(db, 'delete_entries', () => {
      const rows = readDeleteTargets(
        db,
        chunk.map((target) => target.id),
      );
      const passToTwins = twinHandover(db, chunk);
      const went = chunk.filter(({ id, reason }) => {
        const row = rows.get(id);
        return row !== undefined && deleteTargetRow(db, row, { ...opts, reason }) !== null;
      });
      passToTwins(went);
      const ids = went.map((target) => target.id);
      replaceFtsRows(db, [], ids);
      return ids;
    });
    for (const id of deleted) {
      gone.add(id);
      purgeMirrorBestEffort(hippoRoot, { id, isRaw: false, logPrefix: 'deleteEntry' });
    }
  }
  return targets.map((target) => gone.delete(target.id));
}

function readDeleteTargets(
  db: DatabaseSyncLike,
  ids: readonly string[],
): Map<string, DeleteTarget> {
  const rows = new Map<string, DeleteTarget>();
  for (const chunk of chunked([...new Set(ids)])) {
    const found = cachedStatement(
      db,
      `SELECT ${DELETE_TARGET_COLUMNS} FROM memories WHERE id IN (SELECT value FROM json_each(?))`,
    ).all(JSON.stringify(chunk)) as Array<DeleteTarget>;
    for (const row of found) rows.set(row.id, row);
  }
  return rows;
}

// The child fields a level-2/3 summary is built from (listChildrenOfSummary, generateDagSummary).
const SUMMARY_INPUTS = ['content', 'created', 'dagParentId', 'kind'] as const;

/** The row as loaded, as this write wants it, and as it stands now. */
interface MergeOwnChangesOptions {
  readonly base: MemoryEntry;
  readonly ours: MemoryEntry;
  readonly live: MemoryEntry;
}

function mergeOwnChanges({ base, ours, live }: MergeOwnChangesOptions): MemoryEntry {
  const row: MemoryEntry = { ...live };
  const loaded = new Map(Object.entries(base));
  for (const [key, value] of Object.entries(ours)) {
    if (JSON.stringify(value) !== JSON.stringify(loaded.get(key))) {
      Object.assign(row, { [key]: value });
    }
  }
  return row;
}

export interface BatchWriteAndDeleteOptions {
  readonly files: StoreFiles;
  readonly toWrite: MemoryEntry[];
  readonly toDeleteIds: string[];
  readonly opts?: { snapshot?: ReadonlyMap<string, MemoryEntry>; dormant?: DormantMove[] };
}

/** Writes, deletes and dormant moves in one transaction. With `snapshot`, a write keeps only the
 * fields the caller changed and never resurrects a gone row. Dormant moves (sqlite/dormant/dormant.ts)
 * leave `memories` like a delete; both skip rows no longer auto-deletable. Returns ids that left
 * `memories`. */
export function batchWriteAndDelete(
  db: DatabaseSyncLike,
  { files, toWrite, toDeleteIds, opts }: BatchWriteAndDeleteOptions,
): string[] {
  // One component, so every op keeps the statement order this call has always had.
  const all: FlushComponent = {
    refreshes: [],
    writes: toWrite,
    deletes: toDeleteIds,
    dormant: opts?.dormant ?? [],
  };
  return batchWriteAndDeleteOn(db, {
    files,
    components: [all],
    from: 0,
    opts: { snapshot: opts?.snapshot, holdMs: Infinity },
  }).removedIds;
}

/** Tags a flush error with the ids of the component it stopped at, for the sleep's audit row. */
function noteFailedComponent(err: Error, component: FlushComponent | undefined): void {
  if (!component) return;
  noteFailedUnit(err, [
    ...component.refreshes.map((r) => r.id),
    ...component.writes.map((e) => e.id),
    ...component.deletes,
    ...component.dormant.map((m) => m.entry.id),
  ]);
}

interface BatchWriteAndDeleteOnOptions {
  readonly files: StoreFiles;
  readonly components: readonly FlushComponent[];
  readonly from: number;
  readonly opts: { snapshot?: LoadedRows; holdMs: number; clock?: () => number };
}

/** batchWriteAndDelete on the caller's open store from component `from`, each component whole,
 * closing the transaction at the first component boundary after `holdMs`. Returns the next
 * component's index and the ids that left `memories`.
 */
function batchWriteAndDeleteOn(
  db: DatabaseSyncLike,
  { files, components, from, opts }: BatchWriteAndDeleteOnOptions,
): FlushChunk {
  const now = opts.clock ?? clock;
  const out: ChunkLog = {
    written: [],
    restamped: new Set(),
    removedIds: [],
    rejectedSkips: 0,
    fts: { rows: [], staleIds: [] },
    dirty: { parents: new Set(), tenantById: new Map() },
  };
  // IMMEDIATE: the tombstone probes below read before the first write, and under a deferred BEGIN a
  // concurrent `hippo reject` would make the lock upgrade fail with SQLITE_BUSY and roll back the
  // batch.
  const next = withWriteScope(db, 'flush_chunk', () => {
    const reached = applyUntilHold(db, {
      files,
      components,
      opts: { ...opts, from, clock: now },
      out,
    });
    const removed = new Set(out.removedIds);
    replaceFtsRows(
      db,
      out.fts.rows.filter((row) => !removed.has(row.id)),
      [...out.fts.staleIds, ...out.removedIds],
    );
    // Fire dirty-mark for every collected parent INSIDE the BEGIN, so the dirty flag commits
    // atomically with the writes and deletes.
    for (const parentId of out.dirty.parents) {
      markSummaryDirtyInTx(db, {
        summaryId: parentId,
        tenantId: out.dirty.tenantById.get(parentId) ?? DEFAULT_TENANT_ID,
        actor: 'batch',
      });
    }
    return reached;
  });
  reportChunk(db, files.hippoRoot, out);
  return { next, removedIds: out.removedIds };
}

// A transaction's first window is 16 ops and each next one doubles, so it reads the rows of at most
// twice the ops it applies, plus 16, however early its hold closes it.
const FIRST_WINDOW_OPS = 16;

interface ApplyUntilHoldOptions {
  readonly files: StoreFiles;
  readonly components: readonly FlushComponent[];
  readonly opts: { from: number; snapshot?: LoadedRows; holdMs: number; clock: () => number };
  readonly out: ChunkLog;
}

/** Applies components from `from` until the hold runs out, each window of them planned on one
 * read; the next index. */
function applyUntilHold(
  db: DatabaseSyncLike,
  { files, components, opts, out }: ApplyUntilHoldOptions,
): number {
  const begunAt = opts.clock();
  let next = opts.from;
  let window: PlannedWindow | undefined;
  let windowOps = FIRST_WINDOW_OPS;
  do {
    const at = next++;
    try {
      if (window === undefined || at >= window.until) {
        window = planWindow(db, files, components, {
          from: at,
          maxOps: windowOps,
          snapshot: opts.snapshot,
        });
        windowOps = Math.min(windowOps * 2, ID_CHUNK);
      }
      applyComponent(db, {
        component: components[at]!,
        writes: window.writes[at - window.from]!,
        refused: window.refused,
        out,
      });
    } catch (err) {
      if (err instanceof Error) noteFailedComponent(err, components[at]);
      throw err;
    }
  } while (next < components.length && opts.clock() - begunAt < opts.holdMs);
  return next;
}

/** Where the next transaction starts, and the ids this one removed from `memories`. */
interface FlushChunk {
  next: number;
  removedIds: string[];
}

/** What one transaction did, for its full-text rows, dirty marks, mirrors and warning. */
interface ChunkLog {
  written: MemoryEntry[];
  restamped: Set<string>;
  removedIds: string[];
  rejectedSkips: number;
  fts: FtsChanges;
  dirty: DirtyParents;
}

interface ApplyComponentOptions {
  readonly component: FlushComponent;
  readonly writes: readonly PlannedWrite[];
  readonly refused: ReadonlyMap<string, RejectedValueRow>;
  readonly out: ChunkLog;
}

/** One component in the open transaction, in the order a single batch always ran: pin-checked
 * deletes, writes, dormant moves, row deletes. */
function applyComponent(
  db: DatabaseSyncLike,
  { component, writes, refused, out }: ApplyComponentOptions,
): void {
  // Snapshot every doomed row's dag_parent_id before the deletes: consolidation flushes through
  // here every cycle, so without it parents would never be marked dirty for decay, merge or
  // garbage-collect.
  // A row pinned after the caller decided to delete it survives.
  const deletable =
    component.deletes.length > 0 ? readAutoDeletableRows(db, component.deletes, out.dirty) : [];
  applyPlannedWrites(db, writes, refused, out);
  moveDormantAndDelete(db, component.dormant, deletable, out);
}

/** A component's writes, one a row: v39 batch writers bypass writeEntry, so store-derived
 * origins are stamped here (a NULL origin hides new memories from ambient context). */
function componentOps(
  files: StoreFiles,
  component: FlushComponent,
): Array<MemoryEntry | StrengthRefresh> {
  // A row queued twice keeps its first place and its last version, the one the merge compares;
  // refreshes come first, so a later write of the same row replaces its refresh.
  const ops = new Map<string, MemoryEntry | StrengthRefresh>(
    component.refreshes.map((r) => [r.id, r]),
  );
  for (const entry of component.writes) ops.set(entry.id, stampOriginProject(files, entry));
  return [...ops.values()];
}

/** After COMMIT: warn about refused writes, then sync mirrors once for what landed. */
function reportChunk(db: DatabaseSyncLike, hippoRoot: string, out: ChunkLog): void {
  if (out.rejectedSkips > 0) {
    log.warn(
      `batchWriteAndDelete: skipped ${out.rejectedSkips} write(s) whose content matches a rejected value (tombstone ` +
        `hit during the batch transaction)`,
    );
  }
  // A skipped write never landed, so a mirror would bring back the text that the skip kept out.
  writeRowMirrors(db, hippoRoot, out.written, out.restamped);
  for (const id of out.removedIds) {
    purgeMirrorBestEffort(hippoRoot, { id, isRaw: false, logPrefix: 'batchWriteAndDelete' });
  }
}

/** Moves eligible dormant rows out, then deletes them with the doomed rows, recording every
 * removed id. */
function moveDormantAndDelete(
  db: DatabaseSyncLike,
  dormantMoves: readonly DormantMove[],
  deletable: ReturnType<typeof readAutoDeletableRows>,
  out: ChunkLog,
): void {
  // Dormant moves: same eligibility and DAG bookkeeping as deletes.
  const movable: DormantMove[] = [];
  if (dormantMoves.length > 0) {
    const byId = new Map(dormantMoves.map((m) => [m.entry.id, m]));
    for (const row of readAutoDeletableRows(db, [...byId.keys()], out.dirty)) {
      movable.push(byId.get(row.id)!);
    }
  }
  for (const move of movable) {
    insertDormantRow(db, move);
  }
  const doomed = [...deletable.map((row) => row.id), ...movable.map((m) => m.entry.id)];
  for (const chunk of chunked(doomed)) {
    const ids = JSON.stringify(chunk);
    deleteMemoryOnlyGraphRows(db, { sql: 'SELECT value FROM json_each(?)', params: [ids] });
    cachedStatement(db, 'DELETE FROM memories WHERE id IN (SELECT value FROM json_each(?))').run(
      ids,
    );
  }
  unlinkRemovedRows(db, [
    ...deletable.map((r) => [r.tenant_id ?? DEFAULT_TENANT_ID, r.id, r.dag_level ?? 0] as const),
    ...movable.map((m) => [m.entry.tenantId, m.entry.id, m.entry.dagLevel] as const),
  ]);
  for (const id of doomed) out.removedIds.push(id);
}

/** Frees what sat under each removed (tenant, id, level) row. */
function unlinkRemovedRows(
  db: DatabaseSyncLike,
  rows: ReadonlyArray<readonly [string, string, number]>,
): void {
  for (const [tenantId, ids] of idsByTenant(rows.map(([tenantId, id]) => [tenantId, id]))) {
    unlinkChildrenInTx(db, tenantId, ids);
  }
  // The dormant scan reads every snapshot, so a sleep that fades only leaves must not pay it.
  const summaries = rows.filter(([, , level]) => level >= DAG_LEVEL.topic);
  for (const [tenantId, ids] of idsByTenant(summaries.map(([tenantId, id]) => [tenantId, id]))) {
    unlinkDormantChildrenInTx(db, tenantId, ids);
  }
}

/** DAG parents to mark dirty inside the batch transaction, with the tenant each belongs to. */
interface DirtyParents {
  parents: Set<string>;
  tenantById: Map<string, string>;
}

/** The still auto-deletable rows among `ids`, recording each one's DAG parent as dirty. */
function readAutoDeletableRows(
  db: DatabaseSyncLike,
  ids: readonly string[],
  dirty: DirtyParents,
): Array<{
  id: string;
  dag_parent_id: string | null;
  tenant_id: string | null;
  dag_level: number | null;
}> {
  const rows = cachedStatement(
    db,
    `SELECT id, dag_parent_id, tenant_id, dag_level FROM memories WHERE id IN (SELECT value FROM json_each(?)) AND ` +
      `${AUTOMATIC_DELETE.sql}`,
  ).all(JSON.stringify(ids), ...AUTOMATIC_DELETE.params) as Array<{
    id: string;
    dag_parent_id: string | null;
    tenant_id: string | null;
    dag_level: number | null;
  }>;
  for (const row of rows) {
    if (row.dag_parent_id) {
      dirty.parents.add(row.dag_parent_id);
      dirty.tenantById.set(row.dag_parent_id, row.tenant_id ?? DEFAULT_TENANT_ID);
    }
  }
  return rows;
}

/** The row a write lands as: a refresh sets its strength on the live row (none when the row is
 * gone); a full write keeps what others changed since `base` was loaded. */
function batchRow(
  op: MemoryEntry | StrengthRefresh,
  base: MemoryEntry | undefined,
  live: MemoryEntry | undefined,
): MemoryEntry | undefined {
  if (!('content' in op)) return live && { ...live, strength: op.strength };
  return base && live ? mergeOwnChanges({ base, ours: op, live }) : op;
}

// A decay refresh changes only strength, so it lands as a one-column UPDATE; a blank successor link
// takes the full writer, which stores it as none (D-0002).
function isStrengthRefresh(
  op: MemoryEntry | StrengthRefresh,
  live: MemoryEntry | undefined,
): boolean {
  return !('content' in op) && live !== undefined && live.supersededBy !== '';
}

function writeStrength(db: DatabaseSyncLike, row: MemoryEntry): void {
  cachedStatement(db, 'UPDATE memories SET strength = ?, updated_at = ? WHERE id = ?').run(
    row.strength,
    handleSqlStamp(db),
    row.id,
  );
}

/** The writes of components [from, until), planned on their live rows and tombstones read
 * together. */
interface PlannedWindow {
  readonly from: number;
  readonly until: number;
  readonly writes: readonly (readonly PlannedWrite[])[];
  readonly refused: ReadonlyMap<string, RejectedValueRow>;
}

// Components share no id, and none changes another's rows before the chunk ends, so rows read ahead
// stay current. The probe runs on THIS connection inside the transaction: the producer's check ran
// earlier on another connection, so a reject committed in between would be re-inserted.
function planWindow(
  db: DatabaseSyncLike,
  files: StoreFiles,
  components: readonly FlushComponent[],
  at: { from: number; maxOps: number; snapshot: LoadedRows | undefined },
): PlannedWindow {
  const ops: Array<Array<MemoryEntry | StrengthRefresh>> = [];
  let count = 0;
  for (let i = at.from; i < components.length && (i === at.from || count < at.maxOps); i++) {
    ops.push(componentOps(files, components[i]!));
    count += ops[ops.length - 1]!.length;
  }
  const liveRows = liveRowsById(
    db,
    ops.flat().map((op) => op.id),
  );
  const planned = ops.map((list) =>
    list.flatMap((op) => plannedWrite(op, at.snapshot?.get(op.id), liveRows)),
  );
  const writes = withoutLostMerges(db, planned, at.snapshot);
  return {
    from: at.from,
    until: at.from + ops.length,
    writes,
    // A refresh brings no content, so no tombstone can refuse it.
    refused: refusedWrites(
      db,
      writes.flat().filter((write) => !write.strengthOnly),
    ),
  };
}

function plannedWrite(
  op: MemoryEntry | StrengthRefresh,
  base: MemoryEntry | undefined,
  liveRows: ReadonlyMap<string, MemoryRow>,
): PlannedWrite[] {
  const liveRow = liveRows.get(op.id);
  const live = liveRow ? rowToEntry(liveRow) : undefined;
  const row = batchRow(op, base, live);
  return row ? [{ row, base, live, liveRow, strengthOnly: isStrengthRefresh(op, live) }] : [];
}

// A refused write is skipped, never thrown, so the rest lands.
function applyPlannedWrites(
  db: DatabaseSyncLike,
  planned: readonly PlannedWrite[],
  refused: ReadonlyMap<string, RejectedValueRow>,
  out: ChunkLog,
): void {
  for (const { row, base, live, strengthOnly } of planned) {
    if (strengthOnly) {
      writeStrength(db, row);
      out.written.push(row);
      out.restamped.add(row.id);
      continue;
    }
    const tombstone = refused.get(row.id);
    if (tombstone) {
      auditRefusal(db, row, tombstone);
      out.rejectedSkips++;
      continue;
    }
    if (base && !live) continue;
    writeBatchRow(db, row, live, out);
  }
}

/** One write of a batch: the row it lands as, the snapshot row and live row it came from, and
 * the live row's columns. */
interface PlannedWrite {
  readonly row: MemoryEntry;
  readonly base: MemoryEntry | undefined;
  readonly live: MemoryEntry | undefined;
  readonly liveRow: MemoryRow | undefined;
  readonly strengthOnly: boolean;
}

/** The rows among `ids`, by id, in chunked IN lists. */
function liveRowsById(db: DatabaseSyncLike, ids: readonly string[]): Map<string, MemoryRow> {
  const rows = new Map<string, MemoryRow>();
  for (const chunk of chunked(ids)) {
    const found = cachedStatement(
      db,
      `SELECT ${MEMORY_SELECT_COLUMNS} FROM memories WHERE id IN (SELECT value FROM json_each(?))`,
    ).all(JSON.stringify(chunk)) as MemoryRow[];
    for (const row of found) rows.set(row.id, row);
  }
  return rows;
}

/** The tombstone each refused write matched, by row id, in one read per tenant.
 * checkRejectionGuard's rule, not a bare probe: a live same-content row a tombstone matches
 * still takes decay and replay updates. */
function refusedWrites(
  db: DatabaseSyncLike,
  planned: readonly PlannedWrite[],
): Map<string, RejectedValueRow> {
  const byTenant = new Map<string, PlannedWrite[]>();
  for (const write of planned) {
    const tenantId = write.row.tenantId ?? DEFAULT_TENANT_ID;
    const writes = byTenant.get(tenantId) ?? [];
    writes.push(write);
    byTenant.set(tenantId, writes);
  }
  const refused = new Map<string, RejectedValueRow>();
  for (const [tenantId, writes] of byTenant) {
    const digests = writes.map((write) => rowDigests(write.row));
    const tombstones = rejectedValues(db, tenantId, digests.flat());
    writes.forEach((write, i) => {
      for (const digest of digests[i]!) {
        const tombstone = tombstones.get(digest);
        if (tombstone && introducesContent(write.liveRow, tenantId, digest)) {
          refused.set(write.row.id, tombstone);
          break;
        }
      }
    });
  }
  return refused;
}

function auditRefusal(db: DatabaseSyncLike, row: MemoryEntry, tombstone: RejectedValueRow): void {
  const target = { tenantId: tombstone.tenantId, actor: 'sleep-batch', targetId: row.id };
  const refused = refusalAudit(target, tombstone);
  audit(db, refused.op, refused);
}

/** Lands one batch row with its full-text and dirty-parent bookkeeping. */
function writeBatchRow(
  db: DatabaseSyncLike,
  row: MemoryEntry,
  live: MemoryEntry | undefined,
  out: ChunkLog,
): void {
  const { written, restamped, fts, dirty } = out;
  written.push(row);
  if (live && sameSharedText(serializeEntry(live), serializeEntry(row))) restamped.add(row.id);
  // Bypass the guard: merges concatenate already-guarded facts, the merge pass checks merged
  // content, and the probe above closes the race; a mid-batch refusal would abort the whole
  // consolidation.
  upsertMemoryRow(db, row);
  // A decay refresh changes no indexed text, and re-indexing it would scan the full index per row.
  const textChanged =
    !live ||
    row.content !== live.content ||
    (row.leadIn || null) !== (live.leadIn || null) ||
    row.tags.join(' ') !== live.tags.join(' ');
  if (textChanged) {
    fts.rows.push(row);
    if (live) fts.staleIds.push(row.id);
  }
  // Hook for writes: a new child, or a change to what its summary reads, marks the parent dirty;
  // decay alone does not.
  if (row.dagParentId && (!live || SUMMARY_INPUTS.some((k) => row[k] !== live[k]))) {
    dirty.parents.add(row.dagParentId);
    dirty.tenantById.set(row.dagParentId, row.tenantId);
  }
}

/** Full-text rows a batch must insert, and the ids whose old rows it must delete first. */
interface FtsChanges {
  rows: MemoryEntry[];
  staleIds: string[];
}

/** Commits whole components in transactions of about `budget.holdMs`, letting other writers in
 * between; returns the ids that left `memories`. The snapshot keeps what other writers changed
 * after the caller loaded its rows. */
export async function commitInChunks(
  db: DatabaseSyncLike,
  files: StoreFiles,
  components: readonly FlushComponent[],
  opts: { snapshot: LoadedRows; budget: WriteBudget },
): Promise<string[]> {
  const { snapshot, budget } = opts;
  const removed: string[] = [];
  let next = 0;
  try {
    let committedAt = 0;
    while (next < components.length) {
      if (next > 0) await budget.pause(committedAt);
      const chunk = batchWriteAndDeleteOn(db, {
        files,
        components,
        from: next,
        opts: {
          snapshot,
          holdMs: budget.holdMs,
          clock: budget.clock,
        },
      });
      committedAt = budget.clock();
      next = chunk.next;
      for (const id of chunk.removedIds) removed.push(id);
    }
  } catch (err) {
    // A unit that threw is already tagged; a throw outside one (a pause, BEGIN or COMMIT) names the
    // chunk's first unit.
    if (err instanceof Error) noteFailedComponent(err, components[next]);
    throw err;
  }
  return removed;
}
