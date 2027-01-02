// hippo.db's EntryWrites group: the writes remember, outcome, supersede, archive and forget run,
// and the shared entry write path.
import { deleteMemoryOnlyGraphRows } from '../graph/graph-writes.js';
import { DAG_LEVEL, type MemoryEntry, markRetrieved } from '../../../base/memory/entry.js';
import { entryAfterOutcome } from '../../../base/memory/keep-rules.js';
import {
  closeHippoDb,
  type DatabaseSyncLike,
  type DbGrant,
  withWriteScope,
} from '../../../db/index.js';
import { rethrowIfStoreBlocked } from '../../../base/util/store-blocked.js';
import {
  RejectedValueError,
  ConflictError,
  CrossTenantIdError,
  memoryNotFoundText,
  NotFoundError,
} from '../../../base/errors/api-errors.js';
import {
  markSummaryDirtyInTx,
  markSummariesDirtyInTx,
  unlinkChildrenInTx,
  unlinkDormantChildrenInTx,
} from './summary-dirty.js';
import { summaryDirtyAudit } from '../../rules/audit-rows.js';
import { errorMessage, log, errorFields } from '../../../base/util/log.js';
import { auditRejectionRefusal, audit } from '../audit/audit-event.js';
import { appendAuditEvents } from '../audit/audit.js';
import { claimSupersede } from './merge-sources.js';
import { readEntriesByIds } from './entry-reads.js';
import {
  stampOriginProject,
  upsertEntryRow,
  syncFtsRow,
  deleteFtsRow,
  replaceFtsRows,
  updateMemoryRows,
} from './entry-row.js';
import {
  writeMarkdownMirror,
  purgeMirrorBestEffort,
  removeEntryMirrors,
} from '../folder-files/mirrors.js';
import { writeBestEffort } from '../../../db/held-writes.js';
import { markMirrorsDue } from '../../../db/due-mirrors.js';
import { deferDueMirrors } from '../folder-files/due-mirrors.js';
import { markChatOpen } from '../folder-files/open-chats.js';
import type { Handles, StoreFiles, StoreModel } from '../runtime/open.js';
import { bindHandleClock, handleSqlStamp } from '../runtime/handle-clock.js';
import { CLI_ACTOR } from '../../../base/scope/actor.js';
import type { RenameSourceOptions } from '../../../base/ports/store/agent-import.js';
import type { StrengthenOptions } from '../../../base/ports/store/recall-writes.js';
import {
  archiveRawMemory,
  markMirrorCleaned,
  refuseRelearning,
  type ArchiveOptions,
} from './raw-archive.js';
import { assertWriteRight, readerReaches, targetReader } from '../../../base/scope/recall-scope.js';
import type {
  EntryTarget,
  EntryWrite,
  EntryWrites,
  OutcomeWrite,
  RawArchive,
  RowRemovalWrite,
  SupersedeWrite,
} from '../../../base/ports/store.js';
import type { PinWrite, RemovedAlongside } from '../../../base/ports/store/entry-writes.js';
import type { AppendAuditOptions } from '../../../base/ports/store/types.js';
import { deleteEntryCore } from './delete-and-batch.js';
import { markNamed } from '../review/forgotten.js';
import { updateStatsUnlessBusy } from './index-and-stats.js';
import { openStore } from '../runtime/handles.js';
import { bound } from '../runtime/bound.js';
import { readMemoryReach } from '../runtime/tenant-lookup.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { notSupersededIn } from '../../../db/sql-predicates.js';
import { memoryIdOrNull, type MemoryId } from '../../../base/memory/memory-id.js';

export interface WriteEntryOptions {
  actor?: string;
  /** Runs after the row commits and before the mirrors, on an idle connection; keep it
   * best-effort. */
  afterCommit?: () => void;
}

/** Store-side only, never exported from a package entry: `afterWrite` hands the write's own db
 * handle to the hook. */
interface WriteEntryInternalOptions extends WriteEntryOptions {
  /** Runs in the same SAVEPOINT as the INSERT, so a throw rolls the row back. */
  afterWrite?: (db: DatabaseSyncLike, memoryId: string) => void;
}

/** Writes a promoted copy on the caller's open store; with `auditAs` the `promote` audit row
 * joins the INSERT's SAVEPOINT, so both or neither. */
export function writePromotedEntry(
  db: DatabaseSyncLike,
  files: StoreFiles,
  entry: MemoryEntry,
  opts: {
    readonly actor?: string;
    readonly sourceId: string;
    readonly auditAs?: { tenantId: string; actor: string };
  },
): void {
  const { auditAs, sourceId } = opts;
  const afterWrite =
    auditAs &&
    ((own: DatabaseSyncLike, globalId: string) => {
      appendAuditEvents(own, [
        {
          tenantId: auditAs.tenantId,
          actor: auditAs.actor,
          op: 'promote',
          targetId: globalId,
          metadata: { sourceId },
        },
      ]);
    });
  writeEntryOn(db, files, entry, { actor: opts.actor, afterWrite });
}

/** writeEntry for each of `entries` in one transaction, so all land or none; each keeps its
 * audit row, and mirrors follow the commit. Returns how many were written; an empty list opens
 * no store. */
export function writeEntriesTogether(
  db: DatabaseSyncLike,
  files: StoreFiles,
  entries: readonly MemoryEntry[],
): number {
  const stamped = entries.map((entry) => stampOriginProject(files, entry));
  try {
    withWriteScope(db, 'write_entries_together', () => {
      for (const entry of stamped) writeEntryDbOnly(db, entry, { leaveIndex: true });
      // One scan of the index for the batch, not one per row; the last write of an id counts.
      const last = new Map(stamped.map((entry) => [entry.id, entry]));
      replaceFtsRows(db, [...last.values()], [...last.keys()]);
    });
    for (const entry of stamped) writeEntryMirrors(db, files.hippoRoot, entry);
  } catch (error) {
    // The scope has unwound, so the refusal row outlives the rollback, as writeEntry's does.
    if (error instanceof RejectedValueError) auditRejectionRefusal(db, error, CLI_ACTOR);
    throw error;
  }
  return stamped.length;
}

/** Runs `fill` in one transaction; each `put` writes one entry and returns false when the store
 * rejects its value, leaving that row's refusal audit and the rest of the batch. Mirrors follow the
 * commit. Returns how many were written.
 */
export function writeEntriesSkippingRejected(
  db: DatabaseSyncLike,
  files: StoreFiles,
  fill: (put: (entry: MemoryEntry) => boolean) => void,
  actor = CLI_ACTOR,
): number {
  const written: MemoryEntry[] = [];
  withWriteScope(db, 'write_entries_skipping_rejected', () => {
    fill((entry) => {
      const stamped = stampOriginProject(files, entry);
      try {
        writeEntryDbOnly(db, stamped, { actor });
      } catch (error) {
        // Skipped like a tombstoned value, so one foreign id cannot abort a sync or share batch;
        // the audit ops are a published list, so the refusal is logged instead of audited.
        if (error instanceof CrossTenantIdError) {
          log.warn(`${error.message}; row skipped`, errorFields(error));
          return false;
        }
        if (!(error instanceof RejectedValueError)) throw error;
        auditRejectionRefusal(db, error, actor);
        return false;
      }
      written.push(stamped);
      return true;
    });
  });
  for (const entry of written) writeEntryMirrors(db, files.hippoRoot, entry);
  return written.length;
}

/** Adds `tag` to each of a tenant's rows that lacks it, in `ids` order, all in one transaction;
 * an id the tenant does not hold is skipped. */
export function addTagToEntries(
  db: DatabaseSyncLike,
  files: StoreFiles,
  tenantId: string,
  ids: readonly string[],
  tag: string,
): void {
  const live = readEntriesByIds(db, ids, tenantId);
  const tagged = [...new Set(ids)].flatMap((id) => {
    const entry = live.get(id);
    return !entry || entry.tags.includes(tag) ? [] : [{ ...entry, tags: [...entry.tags, tag] }];
  });
  if (tagged.length > 0) writeEntriesTogether(db, files, tagged);
}

/** writeEntry on the caller's open store, so a loop of writes opens the store once; each row
 * still commits alone. `opts.afterWrite` shares the INSERT's SAVEPOINT. */
export function writeEntryOn(
  db: DatabaseSyncLike,
  files: StoreFiles,
  entry: MemoryEntry,
  opts?: WriteEntryInternalOptions,
): void {
  try {
    const stamped = stampOriginProject(files, entry);
    writeEntryDbOnly(db, stamped, opts);
    opts?.afterCommit?.();
    writeEntryMirrors(db, files.hippoRoot, stamped);
  } catch (error) {
    // writeEntryDbOnly's write scope has already unwound here, so the refusal audit lands
    // post-rollback in a fresh implicit transaction; then rethrow so the caller sees it.
    if (error instanceof RejectedValueError) {
      auditRejectionRefusal(db, error, opts?.actor ?? CLI_ACTOR);
    }
    throw error;
  }
}

/** DB-only write path: upsert, afterWrite hook and audit row inside one withWriteScope; the
 * caller owns `db` and must call `writeEntryMirrors` after any outer tx commits, so a
 * rolled-back tx never leaves orphan markdown. The audit row commits atomically with the INSERT. */
export function writeEntryDbOnly(
  db: DatabaseSyncLike,
  entry: MemoryEntry,
  opts?: Pick<WriteEntryInternalOptions, 'actor' | 'afterWrite'> & { leaveIndex?: boolean },
): void {
  // Inside a caller's transaction (e.g. supersede's BEGIN IMMEDIATE) the scope is a SAVEPOINT, so a
  // throw here rolls back only this write and leaves the outer open.
  withWriteScope(db, 'write_entry', () => {
    upsertEntryRow(db, entry, opts);
    opts?.afterWrite?.(db, entry.id);
    auditEntryWrite(db, entry, opts?.actor ?? CLI_ACTOR);
  });
}

/** What follows a row's upsert inside its write scope: the remember row, last of the write's
 * audit rows, then the summary parent's dirty mark. */
export function auditEntryWrite(db: DatabaseSyncLike, entry: MemoryEntry, actor: string): void {
  const tenantId = entry.tenantId;
  audit(db, 'remember', {
    targetId: entry.id,
    metadata: rememberAuditMetadata(entry),
    actor,
    tenantId,
  });
  // A child write marks its summary parent dirty for the sleep-cycle rebuild; most writes have no
  // parent, so the hot path pays one null check.
  if (entry.dagParentId) {
    markSummaryDirtyInTx(db, { summaryId: entry.dagParentId, tenantId: entry.tenantId, actor });
  }
}

/** What a row write's `remember` audit row records. */
function rememberAuditMetadata(entry: MemoryEntry) {
  return { kind: entry.kind ?? 'distilled', scope: entry.scope ?? null };
}

/** Markdown mirror path, invoked AFTER commit (a rolled-back tx must leave no orphan markdown). */
export function writeEntryMirrors(
  db: DatabaseSyncLike,
  hippoRoot: string,
  entry: MemoryEntry,
): void {
  writeBestEffort(`${entry.id}.md`, () => writeMarkdownMirror(db, hippoRoot, entry));
}

/** No ids, or a run that ablates the recall boost: nothing to strengthen, so no handle opens and
 * no scope starts. */
function strengthensNothing(ids: readonly string[], opts: StrengthenOptions): boolean {
  return ids.length === 0 || opts.recallBoostAblated;
}

/** strengthenRetrieved on an open handle in its own write scope, a savepoint inside a caller's
 * transaction, so a recall's last writes share one handle. */
export function strengthenRetrievedInOwnTx(
  db: DatabaseSyncLike,
  ids: readonly string[],
  opts: StrengthenOptions,
  rules: StoreModel,
): Set<string> {
  if (strengthensNothing(ids, opts)) return new Set();
  try {
    return withWriteScope(db, 'strengthen_retrieved', () =>
      strengthenRetrievedOn(db, ids, opts, rules),
    );
  } catch (error) {
    warnStrengthenFailed(error);
    return new Set();
  }
}

function warnStrengthenFailed<E>(error: E): void {
  log.warn(`retrieval stats not saved (${errorMessage(error)})`, errorFields(error));
}

/** Strengthen what a recall returned from the global store, on a handle of its own: only the
 * four retrieval columns of the live row change. Best effort: a failure logs and never fails the
 * read. Returns the ids found there. */
export function strengthenRetrieved(
  hippoRoot: string,
  ids: readonly string[],
  opts: StrengthenOptions,
  rules: StoreModel,
  grant: DbGrant,
): Set<string> {
  if (strengthensNothing(ids, opts)) return new Set();
  let db: DatabaseSyncLike;
  try {
    db = bindHandleClock(grant.open(hippoRoot), rules.clock);
  } catch (error) {
    rethrowIfStoreBlocked(error);
    warnStrengthenFailed(error);
    return new Set();
  }
  try {
    return strengthenRetrievedInOwnTx(db, ids, opts, rules);
  } finally {
    closeHippoDb(db);
  }
}

// One statement text for any number of rows. Numbers round-trip through JSON exactly from 1e-80 up;
// only the cached strength of a long-decayed wrong memory falls below, and that one may land a unit
// in the last place off.
const RETRIEVAL_UPDATE_SQL =
  `WITH v AS (SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS rc, ` +
  `json_extract(value, '$[2]') AS lr, json_extract(value, '$[3]') AS hl, json_extract(value, '$[4]') AS st ` +
  `FROM json_each(?)) UPDATE memories SET retrieval_count = v.rc, last_retrieved = v.lr, half_life_days = v.hl, ` +
  `strength = v.st FROM v WHERE memories.id = v.id`;

/** strengthenRetrieved on the caller's handle, inside the caller's transaction. Throws; the
 * caller decides. */
export function strengthenRetrievedOn(
  db: DatabaseSyncLike,
  ids: readonly string[],
  opts: StrengthenOptions,
  rules: StoreModel,
): Set<string> {
  const found = new Set<string>();
  if (strengthensNothing(ids, opts)) return found;
  const byId = readEntriesByIds(db, ids, opts.tenantId);
  const live = [...new Set(ids)].flatMap((id) => byId.get(id) ?? []);
  const updated = markRetrieved(live, rules.clock(), rules.strength);
  if (updated.length === 0) return found;
  const rows = updated.map((e) => [
    e.id,
    e.retrievalCount,
    e.lastRetrieved,
    e.halfLifeDays,
    e.strength,
  ]);
  cachedStatement(db, RETRIEVAL_UPDATE_SQL).run(JSON.stringify(rows));
  for (const e of updated) found.add(e.id);
  return found;
}

/** Rewrites a live row's tags and its full-text row on the caller's transaction, with no audit
 * row. */
export function setEntryTagsInTx(db: DatabaseSyncLike, entry: MemoryEntry): void {
  cachedStatement(
    db,
    `UPDATE memories SET tags_json = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`,
  ).run(JSON.stringify(entry.tags), handleSqlStamp(db), entry.id, entry.tenantId);
  syncFtsRow(db, entry);
}

/** Removes a row from `memories` and full-text search on the caller's transaction, as sleep's
 * dormant move does, and marks its summary parent dirty. */
export function deleteEntryRowInTx(db: DatabaseSyncLike, entry: MemoryEntry, actor: string): void {
  deleteMemoryOnlyGraphRows(db, {
    sql: 'SELECT id FROM memories WHERE id = ? AND tenant_id = ?',
    params: [entry.id, entry.tenantId],
  });
  cachedStatement(db, 'DELETE FROM memories WHERE id = ? AND tenant_id = ?').run(
    entry.id,
    entry.tenantId,
  );
  deleteFtsRow(db, entry.id);
  unlinkChildrenInTx(db, entry.tenantId, [entry.id]);
  if (entry.dagLevel >= DAG_LEVEL.topic) unlinkDormantChildrenInTx(db, entry.tenantId, [entry.id]);
  if (entry.dagParentId) {
    markSummaryDirtyInTx(db, { summaryId: entry.dagParentId, tenantId: entry.tenantId, actor });
  }
}

// The last value given for an id wins, as a row-by-row write left it: UPDATE FROM applies any one
// of an id's matches.
const lastPerId = (pairs: ReadonlyArray<readonly [string, number | string]>): string =>
  JSON.stringify([...new Map(pairs)]);

const HALF_LIFE_UPDATE_SQL =
  `WITH v AS (SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS hl FROM json_each(?)) ` +
  `UPDATE memories SET half_life_days = v.hl FROM v WHERE memories.id = v.id`;

/** One half-life per memory id, in one statement on the caller's transaction. */
export function setHalfLives(
  db: DatabaseSyncLike,
  rows: readonly { id: string; halfLifeDays: number }[],
): void {
  if (rows.length === 0) return;
  cachedStatement(db, HALF_LIFE_UPDATE_SQL).run(lastPerId(rows.map((r) => [r.id, r.halfLifeDays])));
}

/** A tenant's project `from` and the project `into` that takes its rows. */
export interface OriginMoveOptions {
  readonly tenantId: string;
  readonly from: string;
  readonly into: string;
}

/** Moves every row of `from` in a tenant to project `into`. */
export function restampOriginProject(
  db: DatabaseSyncLike,
  { tenantId, from, into }: OriginMoveOptions,
): void {
  cachedStatement(
    db,
    `UPDATE memories SET origin_project = ?, updated_at = ? WHERE tenant_id = ? AND origin_project = ?`,
  ).run(into, handleSqlStamp(db), tenantId, from);
}

const ORIGIN_STAMP_SQL =
  `WITH v AS (SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS origin FROM json_each(?)) ` +
  `UPDATE memories SET origin_project = v.origin, updated_at = ? FROM v ` +
  `WHERE memories.id = v.id AND memories.tenant_id = ?`;

/** Stamps each id with its project, in one statement. */
export function stampOriginProjects(
  db: DatabaseSyncLike,
  tenantId: string,
  rows: readonly { id: string; origin: string }[],
): void {
  if (rows.length === 0) return;
  cachedStatement(db, ORIGIN_STAMP_SQL).run(
    lastPerId(rows.map((r) => [r.id, r.origin])),
    handleSqlStamp(db),
    tenantId,
  );
}

/** A tenant's row `id` and the source names it moves `from` and `to`. */
interface RenameEntrySourceOptions {
  readonly tenantId: string;
  readonly id: string;
  readonly from: string;
  readonly to: string;
}

/** Renames a live row's source from `from` to `to`; the count is 0 when another writer moved or
 * superseded it first. */
export function renameEntrySource(
  db: DatabaseSyncLike,
  { tenantId, id, from, to }: RenameEntrySourceOptions,
): number {
  const moved = cachedStatement(
    db,
    `UPDATE memories SET source = ? WHERE id = ? AND tenant_id = ? AND source = ? AND ${notSupersededIn()}`,
  ).run(to, id, tenantId, from);
  return Number(moved.changes ?? 0);
}

/** Renames a row's source and, when `origin` is not null, its project; the count is 0 when the
 * row is gone or moved. */
export function renameEntrySourceAndOrigin(
  db: DatabaseSyncLike,
  tenantId: string,
  id: string,
  options: RenameSourceOptions,
): number {
  const { from, to, origin } = options;
  const done = cachedStatement(
    db,
    `UPDATE memories SET source = ?, origin_project = COALESCE(?, origin_project) WHERE id = ? AND tenant_id = ? ` +
      `AND source = ?`,
  ).run(to, origin, id, tenantId, from);
  return Number(done.changes ?? 0);
}

/** A tenant's row `id` and the row `newId` that supersedes it. */
interface SupersedeEntryOptions {
  readonly tenantId: string;
  readonly id: string;
  readonly newId: string;
}

/** Marks `id` superseded by `newId`; false when another writer superseded it first. */
export function supersedeEntry(
  db: DatabaseSyncLike,
  { tenantId, id, newId }: SupersedeEntryOptions,
): boolean {
  const result = cachedStatement(
    db,
    `UPDATE memories SET superseded_by = ? WHERE id = ? AND tenant_id = ? AND ${notSupersededIn()}`,
  ).run(newId, id, tenantId);
  return Number(result.changes ?? 0) !== 0;
}

/** claimSupersede in the caller's transaction, with the supersede audit row. */
export function supersedeInTx(
  db: DatabaseSyncLike,
  claim: SupersedeEntryOptions & { actor: string },
): boolean {
  if (!claimSupersede(db, claim)) return false;
  const { tenantId, id, newId, actor } = claim;
  appendAuditEvents(db, [{ tenantId, actor, op: 'supersede', targetId: id, metadata: { newId } }]);
  return true;
}

/** Each call on its own handle; mirrors and the forgotten counter follow the commit, so a
 * rolled-back write leaves neither. */
export function sqliteEntryWrites({ on, files }: Handles): EntryWrites {
  return {
    ...bound<Pick<EntryWrites, 'writeEntry' | 'applyOutcome' | 'setPinned' | 'forget' | 'remove'>>(
      on,
      {
        writeEntry: (db, write) => writeEntryRow(db, files, write),
        applyOutcome: (db, ...args) => writeOutcome(db, files, ...args),
        setPinned: (db, pin) => {
          const entry = commitPinned(db, pin);
          writeEntryMirrors(db, files.hippoRoot, entry);
          return entry;
        },
        forget: (db, removal) => forgetRow(db, files, removal),
        remove: (db, { reason, ...removal }) => {
          const told: Told & Pick<RemovedAlongside, 'alongside'> = { alongside: [], keptRows: [] };
          if (reason !== undefined) {
            const archivedAt = archiveRaw(db, files, { ...removal, reason }, told);
            return { ...told, archivedAt };
          }
          forgetRow(db, files, removal, told);
          return told;
        },
      },
      openStore,
    ),
    ...bound<Pick<EntryWrites, 'archiveRaw' | 'supersede'>>(on, {
      archiveRaw: (db, ...args) => archiveRaw(db, files, ...args),
      supersede: (db, write) => {
        const successor = stampOriginProject(files, write.successor);
        commitSupersede(db, { ...write, successor });
        writeEntryMirrors(db, files.hippoRoot, successor);
        deferDueMirrors(files);
      },
    }),
  };
}

type Told = Pick<ArchiveOptions, 'alongside' | 'keptRows'> & { marked?: true };

/** `told` gets the rows that went with the row, the facts and merged memories that stayed, and
 * whether the row left marks. */
function forgetRow(
  db: DatabaseSyncLike,
  files: StoreFiles,
  removal: RowRemovalWrite,
  told?: Told,
): void {
  const { id, tenantId, actor, ownScope, unasked, named } = removal;
  withWriteScope(db, 'forget_in_reach', () => {
    assertMayChange(db, removal, id);
    const opts = { ...told, actor, ownScope, unasked };
    const row = readEntriesByIds(db, [id], tenantId).get(id);
    if (!deleteEntryCore(db, id, tenantId, opts)) throw notFound(id);
    if (row && !unasked) refuseRelearning(db, row, actor);
    if (named) markNamed(db, tenantId, row, told);
  });
  purgeMirrorBestEffort(files.hippoRoot, { id, isRaw: false, logPrefix: 'deleteEntry' });
  // Rows the delete freed from under this one.
  deferDueMirrors(files);
  updateStatsUnlessBusy(db, files, { forgotten: 1 }, `removed ${id}`);
}

/** A store-side hook writes on the row's handle inside its write scope, so its throw undoes the
 * row. */
export function writeEntryRow(
  db: DatabaseSyncLike,
  files: StoreFiles,
  { entry, actor }: EntryWrite,
  afterWrite?: WriteEntryInternalOptions['afterWrite'],
): void {
  const stamped = stampOriginProject(files, entry);
  writeInOwnTenant(db, stamped, actor, afterWrite);
  writeEntryMirrors(db, files.hippoRoot, stamped);
}

export function writeOutcome(
  db: DatabaseSyncLike,
  files: StoreFiles,
  outcome: OutcomeWrite,
): string[] {
  const memoryIds = applyOutcomeOn(db, outcome, files).map((entry) => entry.id);
  if (memoryIds.length > 0) deferDueMirrors(files);
  return memoryIds;
}

/** Write rights are checked inside the archive's write scope. A store-side hook writes on the
 * same handle inside that scope, so its throw undoes the archive. */
export function archiveRaw(
  db: DatabaseSyncLike,
  files: StoreFiles,
  archive: RawArchive,
  opts?: Told & Pick<ArchiveOptions, 'afterArchive'>,
): string {
  const memoryId = memoryIdOrNull(archive.id);
  if (memoryId === null) throw notFound(archive.id);
  const at = withWriteScope(db, 'archive_raw_in_reach', () => {
    assertMayChange(db, archive, archive.id);
    const { tenantId, named } = archive;
    const row = named && readEntriesByIds(db, [memoryId], tenantId).get(memoryId);
    const archivedAt = archiveRawMemory(db, archive.id, {
      ...opts,
      reason: archive.reason,
      who: archive.actor,
      ownScope: archive.ownScope,
      unasked: archive.unasked,
    });
    markNamed(db, tenantId, row, opts);
    return archivedAt;
  });
  cleanArchivedMirrors(db, files, memoryId);
  deferDueMirrors(files);
  updateStatsUnlessBusy(db, files, { forgotten: 1 }, `removed ${archive.id}`);
  return at;
}

export function notFound(id: string): NotFoundError {
  return new NotFoundError(memoryNotFoundText(id));
}

/** Another tenant's row, or one out of reach, answers as missing, so a caller learns nothing
 * about it. */
function assertMayChange(db: DatabaseSyncLike, target: EntryTarget, id: string): void {
  const reach = readMemoryReach(db, id);
  const own = reach?.tenantId === target.tenantId ? reach : undefined;
  assertWriteRight(targetReader(target), own, id, memoryNotFoundText(id));
}

/** The refusal row lands after `write` has rolled back, in a fresh implicit transaction the
 * aborted one cannot undo. */
export function auditingRefusal<T>(db: DatabaseSyncLike, actor: string, write: () => T): T {
  try {
    return write();
  } catch (err) {
    if (err instanceof RejectedValueError) auditRejectionRefusal(db, err, actor);
    throw err;
  }
}

/** writeEntryRow on the caller's handle, so a sibling group can read on it after the scope has
 * unwound. */
export function writeInOwnTenant(
  db: DatabaseSyncLike,
  entry: MemoryEntry,
  actor: string,
  afterWrite?: WriteEntryInternalOptions['afterWrite'],
): void {
  auditingRefusal(db, actor, () =>
    withWriteScope(db, 'write_entry_in_tenant', () => {
      writeEntryDbOnly(db, entry, { actor, afterWrite });
      markChatOpen(db, entry);
    }),
  );
}

/** The read, row rewrites, audit rows and mirror marks share one BEGIN IMMEDIATE transaction,
 * hippo.db's form of the port's row lock, each a set statement whatever the id count. Returns
 * one entry per applied id with repeats, as callers count them. An outcome never changes
 * content, so the rejected-value guard has nothing to check. */
function applyOutcomeOn(
  db: DatabaseSyncLike,
  outcome: OutcomeWrite,
  rules: StoreModel,
): readonly MemoryEntry[] {
  return withWriteScope(db, 'apply_outcome', () => {
    const read = readEntriesByIds(db, outcome.ids, outcome.tenantId);
    const latest = new Map<string, MemoryEntry>();
    const applied: MemoryEntry[] = [];
    for (const id of outcome.ids) {
      const entry = latest.get(id) ?? read.get(id);
      if (!entry || !readerReaches(targetReader(outcome), entry.scope)) continue;
      const updated = entryAfterOutcome(entry, outcome.good, rules.clock(), rules.strength);
      latest.set(id, updated);
      applied.push(updated);
    }
    const rows = [...latest.values()];
    updateMemoryRows(db, rows);
    // A good outcome drops the churn-stale tag; only those rows' indexed text changes.
    const retagged = rows.filter((row) => row.tags.join(' ') !== read.get(row.id)?.tags.join(' '));
    if (retagged.length > 0) {
      replaceFtsRows(
        db,
        retagged,
        retagged.map((row) => row.id),
      );
    }
    const parents = [...new Set(rows.flatMap((row) => (row.dagParentId ? [row.dagParentId] : [])))];
    const flipped = markSummariesDirtyInTx(db, parents, outcome.tenantId);
    appendAuditEvents(db, outcomeAuditRows(applied, flipped, outcome));
    markMirrorsDue(
      db,
      rows.map((row) => row.id),
    );
    return applied;
  });
}

/** Per applied id, the rows its own write used to add in turn: remember, the parent's first
 * dirty mark, outcome. */
function outcomeAuditRows(
  applied: readonly MemoryEntry[],
  flipped: ReadonlyMap<string, number>,
  outcome: OutcomeWrite,
): AppendAuditOptions[] {
  const { actor, tenantId, good } = outcome;
  const marked = new Set<string>();
  return applied.flatMap((entry) => {
    const rows: AppendAuditOptions[] = [
      {
        tenantId: entry.tenantId,
        actor,
        op: 'remember',
        targetId: entry.id,
        metadata: { ...rememberAuditMetadata(entry), outcome: true },
      },
    ];
    const parent = entry.dagParentId;
    const level = parent ? flipped.get(parent) : undefined;
    if (parent && level !== undefined && !marked.has(parent)) {
      marked.add(parent);
      rows.push(summaryDirtyAudit({ summaryId: parent, tenantId: entry.tenantId, actor }, level));
    }
    rows.push({ tenantId, actor, op: 'outcome', targetId: entry.id, metadata: { good } });
    return rows;
  });
}

function commitPinned(db: DatabaseSyncLike, pin: PinWrite): MemoryEntry {
  const { tenantId, actor, id, pinned } = pin;
  return auditingRefusal(db, actor, () =>
    withWriteScope(db, 'set_pinned', () => {
      assertMayChange(db, pin, id);
      const entry = readEntriesByIds(db, [id], tenantId).get(id);
      if (!entry) throw notFound(id);
      const updated = { ...entry, pinned };
      writeEntryDbOnly(db, updated, { actor });
      appendAuditEvents(db, [{ tenantId, actor, op: 'pin', targetId: id, metadata: { pinned } }]);
      return updated;
    }),
  );
}

/** Reach, the CAS on the old row, the successor's insert and the supersede row in one BEGIN
 * IMMEDIATE transaction. Two racing supersedes: one CAS wins. `afterWrite` runs on the successor's row inside
 * the same scope, so its throw undoes the supersede. */
export function commitSupersede(
  db: DatabaseSyncLike,
  write: SupersedeWrite,
  afterWrite?: WriteEntryInternalOptions['afterWrite'],
): void {
  const { tenantId, actor, oldId, successor } = write;
  // The refusal row lands after the scope has rolled back, in a fresh implicit transaction the
  // aborted one cannot undo.
  auditingRefusal(db, actor, () =>
    withWriteScope(db, 'supersede', () => {
      assertMayChange(db, write, oldId);
      const facts: MemoryEntry[] = [];
      if (!claimSupersede(db, { tenantId, id: oldId, newId: successor.id, actor }, facts)) {
        throw new ConflictError(`Memory ${oldId} already superseded by another writer`);
      }
      writeEntryDbOnly(db, successor, { actor, afterWrite });
      const metadata = {
        newId: successor.id,
        byPerson: write.byPerson,
        facts: facts.length
          ? Object.fromEntries(facts.map((f) => [f.id, [f.confidence, f.halfLifeDays]]))
          : undefined,
      };
      appendAuditEvents(db, [{ tenantId, actor, op: 'supersede', targetId: oldId, metadata }]);
      // A store rebuilt from its files must not bring the old text back as current.
      markMirrorsDue(db, [oldId]);
    }),
  );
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
