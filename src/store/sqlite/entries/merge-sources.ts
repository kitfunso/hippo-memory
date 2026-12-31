// Removes the text hippo made from a source, sleep-merged rows and extracted facts, in the source's
// own removal. Leaf module: delete-and-batch.ts and raw-archive.ts both call it.
import { RejectedValueError } from '../../../base/errors/api-errors.js';
import { takenOver } from '../../../base/memory/keep-rules.js';
import type { MemoryEntry } from '../../../base/memory/entry.js';
import {
  isFactEdit,
  isImportSwap,
  isPersonsRow,
  undoMerges,
  type MergeUndo,
  type SourceRemoval,
} from '../../../base/records/merge-undo.js';
import { markStale, retiredNote, SUPERSEDED_TAG } from '../../../base/memory/stale-mark.js';
import type { LoadedRows } from '../../../base/ports/store/consolidation.js';
import type { UnaskedRemoval } from '../../../base/ports/store/entry-writes.js';
import { ownScopeTouches } from '../../../base/scope/recall-scope.js';
import { duplicateKey, heldTexts } from '../../../base/util/same-text.js';
import { ALL_TENANTS } from '../../../base/util/tenant.js';
import type { DatabaseSyncLike } from '../../../db/index.js';
import { markRewriteDue } from '../../../db/old-text.js';
import { notSupersededIn, SUPERSEDABLE } from '../../../db/sql-predicates.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { audit } from '../audit/audit-event.js';
import { clearCompactionTexts } from '../capture/compaction-rows.js';
import {
  deleteDormantRow,
  dormantFactIds,
  dormantSnapshotsByIds,
  dormantSnapshotsWhere,
  entryField,
  replaceDormantEntry,
} from '../dormant/dormant-rows.js';
import { markMirrorsDue } from '../../../db/due-mirrors.js';
import { deleteMemoryOnlyGraphRows } from '../graph/graph-writes.js';
import { handleSqlStamp } from '../runtime/handle-clock.js';
import { tagsOf } from '../runtime/rule-sql.js';
import { rowsHoldingTexts } from '../sharing/copy-rows.js';
import { readEntriesByIds } from './entry-reads.js';
import { replaceFtsRows, upsertEntryRow } from './entry-row.js';
import { markSummaryDirtyInTx } from './summary-dirty.js';

/** What a caller of a person's removal may add to it. */
export interface RowRemoval extends UnaskedRemoval {
  /** The remover's own personal scope. A row in another person's stays; unset spares every one. */
  readonly ownScope?: string | null;
  /** A fact the person chose to keep, though its source goes. */
  readonly keepId?: string;
  /** Rows that stay whatever names them: none is taken, and a merged one is not cut. */
  readonly stays?: ReadonlySet<string>;
  /** Gets each merged row and fact that goes with the row. */
  readonly alongside?: MemoryEntry[];
  /** Gets each fact and merged row an `unasked` removal leaves. */
  readonly keptRows?: MemoryEntry[];
  /** The caller took what hippo made from all its rows in one step, and clears the index of all. */
  readonly derivedDone?: true;
}

const inReachOf =
  ({ ownScope = null, stays }: RowRemoval) =>
  (row: MemoryEntry): boolean =>
    !stays?.has(row.id) && ownScopeTouches(ownScope, row.scope ?? null);

/** The rows a person or a connector is about to remove from one tenant. */
export interface SourcesLeaving extends RowRemoval {
  readonly tenantId: string;
  readonly ids: readonly string[];
  readonly actor: string;
  /** A reject's text test and the merged rows it found; its own audit row names what goes. */
  readonly rejected?: {
    readonly holds: (text: string) => boolean;
    readonly mergedIds: readonly string[];
  };
  /** The caller deletes the index rows of all that went in one scan. */
  readonly leaveIndex?: true;
}

/** The merged rows and facts that went, and the rows that carry the merged ones' other texts. */
interface DerivedRemoval {
  readonly removed: MemoryEntry[];
  readonly successorIds: string[];
  readonly dormantSuccessorIds: string[];
}

/** Call it before the rows go, in their transaction, and `deferDueMirrors` after the commit. An
 * automatic delete does not call it: a faded source keeps its text in the merged row and facts. */
export function removeDerivedRows(db: DatabaseSyncLike, leaving: SourcesLeaving): DerivedRemoval {
  const { old, facts, merges } = derivedRows(db, leaving);
  const done = undoMergesOf(db, leaving, merges);
  for (const row of old) removeAlong(db, leaving, row, 'held the text of a removed memory');
  for (const fact of facts) removeAlong(db, leaving, fact, 'extracted from a removed memory');
  done.removed.push(...old, ...facts);
  clearCompactionTexts(db, leaving.tenantId);
  forgetReasons(db, leaving.tenantId, [...leaving.ids, ...done.removed.map((row) => row.id)]);
  markRewriteDue(db);
  leaving.alongside?.push(...done.removed);
  return done;
}

/** What `removeDerivedRows` takes with the rows that leave; reads only. */
export function derivedRows(db: DatabaseSyncLike, leaving: SourcesLeaving) {
  const old = importedFormsOf(db, leaving);
  const ids = [...leaving.ids, ...old.map((row) => row.id)];
  const facts = factsOf(db, { ...leaving, ids });
  const merges = mergeUndosOf(db, { ...leaving, ids: [...ids, ...facts.map((fact) => fact.id)] });
  return { old, facts, merges };
}

/** The rows an import put a row that leaves in place of, live or dormant: they hold its text. */
function importedFormsOf(db: DatabaseSyncLike, leaving: SourcesLeaving): MemoryEntry[] {
  const { tenantId, keepId } = leaving;
  const inReach = inReachOf(leaving);
  const found = new Map<string, MemoryEntry>();
  let above = readBoth(db, tenantId, leaving.ids);
  while (above.size > 0) {
    const under = readBoth(db, tenantId, replacedByIds(db, tenantId, [...above.keys()]));
    const next = [...under.values()].filter((row) => {
      const by = above.get(row.supersededBy ?? '');
      const fresh = row.id !== keepId && !found.has(row.id) && inReach(row);
      return fresh && by !== undefined && isImportSwap(row, by);
    });
    above = new Map(next.map((row) => [row.id, row]));
    for (const row of next) found.set(row.id, row);
  }
  return [...found.values()].filter((row) => !leaving.ids.includes(row.id));
}

function replacedByIds(db: DatabaseSyncLike, tenantId: string, ids: readonly string[]): string[] {
  const names = JSON.stringify(ids);
  const rows = cachedStatement(
    db,
    `SELECT id FROM memories WHERE tenant_id = ? AND superseded_by IN (SELECT value FROM json_each(?))
     UNION SELECT id FROM dormant_memories WHERE tenant_id = ?
       AND ${entryField('superseded_by')} IN (SELECT value FROM json_each(?))`,
  ).all(tenantId, names, tenantId, names) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/** Each fact read out of the rows that leave, live or dormant, and each edit a person made of one. */
function factsOf(db: DatabaseSyncLike, leaving: SourcesLeaving): MemoryEntry[] {
  const { tenantId, keepId, unasked, keptRows } = leaving;
  const ids = withDeletedTwins(db, tenantId, leaving.ids);
  const inReach = inReachOf(leaving);
  const live = cachedStatement(
    db,
    `SELECT id FROM memories
     WHERE tenant_id = ? AND kind <> 'raw' AND extracted_from IN (SELECT value FROM json_each(?))`,
  ).all(tenantId, JSON.stringify(ids)) as Array<{ id: string }>;
  const facts = new Map<string, MemoryEntry>();
  const spared = new Set([...ids, ...(keepId === undefined ? [] : [keepId])]);
  const direct = [...live.map((row) => row.id), ...dormantFactIds(db, tenantId, ids)];
  let fresh = [...readBoth(db, tenantId, direct).values()];
  while (fresh.length > 0) {
    fresh = fresh.filter((row) => !spared.has(row.id) && !facts.has(row.id) && inReach(row));
    for (const row of fresh) facts.set(row.id, row);
    const next = readBoth(
      db,
      tenantId,
      fresh.flatMap((row) => row.supersededBy || []),
    );
    fresh = fresh.flatMap((row) => {
      const edit = next.get(row.supersededBy ?? '');
      return edit && isFactEdit(row, edit, facts) ? [edit] : [];
    });
  }
  const found = [...facts.values()];
  if (!unasked) return found;
  keptRows?.push(...found.filter(isPersonsRow));
  return found.filter((fact) => !isPersonsRow(fact));
}

/** Names the row that stays as the source of each fact read out of its deleted twin, so the fact
 * goes when a person removes that row. */
export function passFactsToTwins(
  db: DatabaseSyncLike,
  gone: readonly { readonly id: string; readonly twinId?: string }[],
): void {
  const pairs = gone.flatMap(({ id, twinId }) => (twinId === undefined ? [] : [[id, twinId]]));
  if (pairs.length === 0) return;
  const twinOf = JSON.stringify(Object.fromEntries(pairs));
  const twin = (source: string) => `(SELECT value FROM json_each(?) WHERE key = ${source})`;
  // SAFETY: RETURNING id names one TEXT column.
  const live = cachedStatement(
    db,
    `UPDATE memories SET extracted_from = ${twin('extracted_from')}, updated_at = ?
     WHERE kind <> 'raw' AND extracted_from IN (SELECT key FROM json_each(?)) RETURNING id`,
  ).all(twinOf, handleSqlStamp(db), twinOf) as Array<{ id: string }>;
  markMirrorsDue(
    db,
    live.map((row) => row.id),
  );
  const source = entryField('extracted_from');
  cachedStatement(
    db,
    `UPDATE dormant_memories SET entry_json = json_set(entry_json, '$.extracted_from', ${twin(source)})
     WHERE ${source} IN (SELECT key FROM json_each(?))`,
  ).run(twinOf, twinOf);
}

type TwinTarget = { readonly id: string; readonly twinId?: string };

/** Call it before the deletes, in their transaction: it reads the twins' marks and tags, and the
 * function it returns passes those and the facts of each twin that went to the row that stays. */
export function twinHandover(
  db: DatabaseSyncLike,
  targets: readonly TwinTarget[],
): (went: readonly TwinTarget[]) => void {
  const ids = targets.flatMap(({ id, twinId }) => (twinId === undefined ? [] : [id]));
  const before = readEntriesByIds(db, ids, ALL_TENANTS);
  return (went) => {
    passFactsToTwins(db, went);
    passMarksToTwins(db, went, before);
  };
}

/** An UPDATE, so a row that stays but is gone by now stays gone. */
function passMarksToTwins(
  db: DatabaseSyncLike,
  went: readonly TwinTarget[],
  before: ReadonlyMap<string, MemoryEntry>,
): void {
  const stays = went.flatMap(({ twinId }) => twinId ?? []);
  const kept = readEntriesByIds(db, stays, ALL_TENANTS);
  const changed = new Map<string, MemoryEntry>();
  for (const { id, twinId = '' } of went) {
    const row = changed.get(twinId) ?? kept.get(twinId);
    const gone = before.get(id);
    const taken = row && gone && takenOver(row, gone);
    if (row && taken) changed.set(row.id, { ...row, ...taken });
  }
  const rows = [...changed.values()];
  const update = cachedStatement(
    db,
    `UPDATE memories SET tags_json = ?, outcome_positive = ?, outcome_negative = ?, updated_at = ?
     WHERE id = ?`,
  );
  for (const row of rows) {
    const tags = JSON.stringify(row.tags);
    update.run(tags, row.outcomePositive, row.outcomeNegative, handleSqlStamp(db), row.id);
  }
  const keptIds = rows.map((row) => row.id);
  replaceFtsRows(db, rows, keptIds);
  markMirrorsDue(db, keptIds);
}

/** Marks `id` superseded by `newId`, its summary parent dirty and its facts stale; false when the
 * row is gone or another writer got there first, and then nothing is marked. */
export function claimSupersede(
  db: DatabaseSyncLike,
  { tenantId, id, newId, actor }: { tenantId: string; id: string; newId: string; actor: string },
): boolean {
  const won = cachedStatement(
    db,
    `UPDATE memories SET superseded_by = ? WHERE id = ? AND tenant_id = ? AND ${SUPERSEDABLE} ` +
      'RETURNING dag_parent_id',
  ).get(newId, id, tenantId) as { dag_parent_id: string | null } | undefined;
  if (!won) return false;
  if (won.dag_parent_id) {
    markSummaryDirtyInTx(db, { summaryId: won.dag_parent_id, tenantId, actor });
  }
  staleFactsOf(db, { tenantId, id, actor });
  return true;
}

/** Marks each live fact read out of the replaced row `id` as stale, as a decision marks the memory
 * it replaces, and takes it out of its summary. A person's own text stays as it is. SHORTCUT: a
 * dormant fact keeps no mark; it would need one on restore. */
export function staleFactsOf(
  db: DatabaseSyncLike,
  { tenantId, id, actor }: Pick<SourcesLeaving, 'tenantId' | 'actor'> & { readonly id: string },
): void {
  const found = cachedStatement(
    db,
    `SELECT id FROM memories WHERE tenant_id = ? AND kind <> 'raw' AND ${notSupersededIn()}
       AND extracted_from IN (SELECT value FROM json_each(?))`,
  ).all(tenantId, JSON.stringify(withDeletedTwins(db, tenantId, [id]))) as Array<{ id: string }>;
  const rows = readEntriesByIds(
    db,
    found.map((row) => row.id),
    tenantId,
  );
  const facts = [...rows.values()].filter((row) => !isPersonsRow(row));
  for (const fact of facts) {
    const stale = markStale(fact, SUPERSEDED_TAG);
    // A fact of a deleted twin gets this row's id, so the caller finds it by its source.
    upsertEntryRow(db, { ...stale, extractedFrom: id, dagParentId: null });
    const { id: targetId, kind, scope = null, dagParentId } = fact;
    const retired = retiredNote(fact, { by: 'source_replaced' });
    const row = { kind, scope };
    const metadata = retired ? { ...row, retired } : row;
    audit(db, 'remember', { tenantId, actor, targetId, metadata });
    if (dagParentId) markSummaryDirtyInTx(db, { summaryId: dagParentId, tenantId, actor });
  }
  markMirrorsDue(
    db,
    facts.map((fact) => fact.id),
  );
}

/** `ids` with each twin an older hippo deleted for one of them: its facts still name the twin, and
 * only the twin's audit row says whose text it was. */
function withDeletedTwins(
  db: DatabaseSyncLike,
  tenantId: string,
  ids: readonly string[],
): readonly string[] {
  const all = new Set(ids);
  for (let next = [...ids]; next.length > 0;) {
    const names = JSON.stringify(next);
    // Older versions wrote `duplicate of`.
    const twins = cachedStatement(
      db,
      `SELECT target_id AS id FROM audit_log
       WHERE tenant_id = ? AND op = 'forget' AND target_id IS NOT NULL AND metadata_json IN
         (SELECT json_object('reason', 'dedup: duplicate of ' || value) FROM json_each(?)
          UNION ALL SELECT json_object('reason', 'dedup: same text as ' || value) FROM json_each(?))`,
    ).all(tenantId, names, names) as Array<{ id: string }>;
    next = twins.map((row) => row.id).filter((id) => !all.has(id));
    for (const id of next) all.add(id);
  }
  return [...all];
}

/** A person's reason for retiring a note leaves the audit log with the note, or with its twin. */
export function forgetReasons(
  db: DatabaseSyncLike,
  tenantId: string,
  ids: readonly string[],
): void {
  cachedStatement(
    db,
    `UPDATE audit_log SET metadata_json = json_remove(metadata_json, '$.retired.reason')
     WHERE tenant_id = ? AND op = 'remember' AND target_id IN (SELECT value FROM json_each(?))
       AND instr(metadata_json, '"retired"') > 0 AND json_valid(metadata_json)`,
  ).run(tenantId, JSON.stringify(withDeletedTwins(db, tenantId, ids)));
}

function removeAlong(
  db: DatabaseSyncLike,
  { tenantId, actor, rejected, leaveIndex }: SourcesLeaving,
  { id, dagParentId }: MemoryEntry,
  reason: string,
): void {
  const wasLive = deleteLiveRow(db, tenantId, id, leaveIndex);
  deleteDormantRow(db, tenantId, id);
  if (wasLive) markMirrorsDue(db, [id]);
  if (dagParentId) markSummaryDirtyInTx(db, { summaryId: dagParentId, tenantId, actor });
  if (rejected) return;
  const row = { tenantId, actor, targetId: id };
  if (wasLive) audit(db, 'forget', { ...row, metadata: { reason } });
  else audit(db, 'forget', { ...row, metadata: { reason, dormant: true } });
}

function deleteLiveRow(
  db: DatabaseSyncLike,
  tenantId: string,
  id: string,
  leaveIndex = false,
): boolean {
  deleteMemoryOnlyGraphRows(db, { sql: 'SELECT ?', params: [id] });
  const { changes } = cachedStatement(
    db,
    'DELETE FROM memories WHERE id = ? AND tenant_id = ?',
  ).run(id, tenantId);
  if (!leaveIndex) replaceFtsRows(db, [], [id]);
  return Number(changes ?? 0) > 0;
}

/** The undo of each merged row above the rows that leave, and the ids of those that are live. */
interface MergeUndos {
  readonly undos: readonly MergeUndo[];
  readonly live: ReadonlyMap<string, MemoryEntry>;
}

function mergeUndosOf(db: DatabaseSyncLike, leaving: SourcesLeaving): MergeUndos {
  const { tenantId, ids, rejected, unasked, keptRows } = leaving;
  const none: MergeUndos = { undos: [], live: new Map() };
  const gone = [...readBoth(db, tenantId, ids).values()].filter(
    (row) => row.source !== 'consolidation',
  );
  if (gone.length === 0 && !rejected?.mergedIds.length) return none;
  const above = mergedRowsAbove(db, leaving, gone);
  if (above.live.size + above.dormant.size === 0) return none;
  const merged = [...above.live.values(), ...above.dormant.values()];
  const parentIds = merged.flatMap((row) => row.parents);
  const live = new Map([...readEntriesByIds(db, parentIds, tenantId), ...above.live]);
  const undos = undoMerges({
    gone,
    merged,
    live,
    dormant: new Map([...readDormant(db, tenantId, parentIds), ...above.dormant]),
    rejected: rejected?.holds,
    unasked,
    keptRows,
  });
  return { undos, live: above.live };
}

function undoMergesOf(
  db: DatabaseSyncLike,
  leaving: SourcesLeaving,
  { undos, live }: MergeUndos,
): DerivedRemoval {
  const done: DerivedRemoval = { removed: [], successorIds: [], dormantSuccessorIds: [] };
  for (const undo of undos) {
    if (live.has(undo.row.id)) undoLiveRow(db, leaving, undo, done);
    else undoDormantRow(db, leaving, undo, done);
  }
  return done;
}

function readDormant(
  db: DatabaseSyncLike,
  tenantId: string,
  ids: readonly string[],
): Map<string, MemoryEntry> {
  const snapshots = dormantSnapshotsByIds(db, tenantId, ids);
  return new Map([...snapshots].map(([id, { entry }]) => [id, entry]));
}

/** Rows by id, dormant ones too; a live row outranks a snapshot under its id. */
function readBoth(
  db: DatabaseSyncLike,
  tenantId: string,
  ids: readonly string[],
): Map<string, MemoryEntry> {
  return new Map([...readDormant(db, tenantId, ids), ...readEntriesByIds(db, ids, tenantId)]);
}

const MERGED = { sql: ` AND source = 'consolidation'`, params: [] };

/** The merged rows that name one of `ids` as a source. */
function mergedNaming(
  db: DatabaseSyncLike,
  tenantId: string,
  ids: readonly string[],
): Map<string, MemoryEntry> {
  const rows = cachedStatement(
    db,
    `SELECT id FROM memories WHERE tenant_id = ?${MERGED.sql} AND EXISTS (
       SELECT 1 FROM json_each(${tagsOf('parents_json')}) AS p
       WHERE p.value IN (SELECT value FROM json_each(?)))`,
  ).all(tenantId, JSON.stringify(ids)) as Array<{ id: string }>;
  return readEntriesByIds(
    db,
    rows.map((row) => row.id),
    tenantId,
  );
}

// Above it, one read of each merged row beats a search that compares each row with each text.
const MANY_TEXTS = 50;

function mergedTexts(
  db: DatabaseSyncLike,
  tenantId: string,
): { id: string; content: string; source: string }[] {
  // SAFETY: the SELECT names these three TEXT columns.
  return cachedStatement(
    db,
    `SELECT id, content, source FROM memories WHERE tenant_id = ?${MERGED.sql}`,
  ).all(tenantId) as { id: string; content: string; source: string }[];
}

/** Each merged row in reach that may hold a text of `gone`, or names it directly or through another. */
function mergedRowsAbove(
  db: DatabaseSyncLike,
  leaving: SourcesLeaving,
  gone: readonly MemoryEntry[],
): Pick<SourceRemoval, 'live' | 'dormant'> {
  const { tenantId, ids, rejected } = leaving;
  const inReach = inReachOf(leaving);
  const texts = gone.map((row) => row.content);
  const keys = new Set(texts.map(duplicateKey));
  const holdsOne = (row: { content: string; source: string }): boolean =>
    heldTexts(row).some((text) => keys.has(duplicateKey(text)));
  const holding =
    texts.length > MANY_TEXTS
      ? mergedTexts(db, tenantId).filter(holdsOne)
      : rowsHoldingTexts(db, { tenantId, filter: MERGED }, texts);
  const found = [...holding.map((row) => row.id), ...(rejected?.mergedIds ?? [])];
  const live = new Map(
    [...readEntriesByIds(db, found, tenantId)].filter(([, row]) => inReach(row)),
  );
  // SHORTCUT: reads each dormant merged row of the tenant; a parents column on dormant_memories
  // would read just those above.
  const asleep = dormantSnapshotsWhere(db, { tenantId, source: 'consolidation' })
    .map((snapshot) => snapshot.entry)
    .filter(inReach);
  const dormant = new Map(
    asleep
      .filter((row) => !live.has(row.id))
      .filter((row) => found.includes(row.id) || holdsOne(row))
      .map((row) => [row.id, row]),
  );
  for (let next = [...ids, ...live.keys(), ...dormant.keys()]; next.length > 0;) {
    const named = new Set(next);
    const fresh = [...mergedNaming(db, tenantId, next)].filter(
      ([id, row]) => !live.has(id) && inReach(row),
    );
    const faded = asleep.filter(
      (row) => !live.has(row.id) && !dormant.has(row.id) && row.parents.some((id) => named.has(id)),
    );
    for (const [id, row] of fresh) live.set(id, row);
    for (const row of faded) dormant.set(row.id, row);
    next = [...fresh.map(([id]) => id), ...faded.map((row) => row.id)];
  }
  return { live, dormant };
}

const REASON = 'merged from a removed memory';

function undoDormantRow(
  db: DatabaseSyncLike,
  { tenantId, actor, rejected }: SourcesLeaving,
  { row, successor }: MergeUndo,
  done: DerivedRemoval,
): void {
  if (successor) replaceDormantEntry(db, tenantId, row.id, successor);
  else deleteDormantRow(db, tenantId, row.id);
  done.removed.push(row);
  if (successor) done.dormantSuccessorIds.push(successor.id);
  if (rejected) return;
  const metadata = { reason: REASON, dormant: true };
  audit(db, 'forget', { tenantId, actor, targetId: row.id, metadata });
}

function undoLiveRow(
  db: DatabaseSyncLike,
  { tenantId, actor, rejected, leaveIndex }: SourcesLeaving,
  undo: MergeUndo,
  done: DerivedRemoval,
): void {
  const { id } = undo.row;
  deleteLiveRow(db, tenantId, id, leaveIndex);
  const written = undo.successor && writeUnlessRejected(db, undo.successor);
  relinkSources(db, undo, written?.id ?? null);
  done.removed.push(undo.row);
  if (written) done.successorIds.push(written.id);
  if (rejected) return;
  audit(db, 'forget', { tenantId, actor, targetId: id, metadata: { reason: REASON } });
  if (!written) return;
  const { kind, scope = null } = written;
  audit(db, 'remember', { tenantId, actor, targetId: written.id, metadata: { kind, scope } });
}

/** Gives the freed sources their life back, and points what the row had replaced at its successor. */
function relinkSources(
  db: DatabaseSyncLike,
  { row, freedIds }: MergeUndo,
  successorId: string | null,
): void {
  const stamp = handleSqlStamp(db);
  // A row that a reviewer merged into this one comes back when nothing takes this one's place.
  // SAFETY: RETURNING id names one TEXT column.
  const moved = cachedStatement(
    db,
    `UPDATE memories SET superseded_by = ?, updated_at = ?
     WHERE tenant_id = ? AND superseded_by = ? RETURNING id`,
  ).all(successorId ?? row.supersededBy ?? null, stamp, row.tenantId, row.id) as Array<{
    id: string;
  }>;
  // The plus sign keeps SQLite on the id: by tenant it reads each row of the store.
  cachedStatement(
    db,
    `UPDATE memories SET half_life_days = MAX(half_life_days, ?),
       last_retrieved = MAX(last_retrieved, ?), updated_at = ?
     WHERE +tenant_id = ? AND id IN (SELECT value FROM json_each(?))`,
  ).run(row.halfLifeDays, row.lastRetrieved, stamp, row.tenantId, JSON.stringify(freedIds));
  const changed = [row.id, ...(successorId ? [successorId] : []), ...freedIds];
  markMirrorsDue(db, [...changed, ...moved.map((other) => other.id)]);
}

// A tombstone on the merged text itself must not stop the removal.
function writeUnlessRejected(db: DatabaseSyncLike, entry: MemoryEntry): MemoryEntry | null {
  try {
    upsertEntryRow(db, entry);
    return entry;
  } catch (error) {
    if (error instanceof RejectedValueError) return null;
    throw error;
  }
}

/** One planned write of sleep's flush. */
interface PlannedMerge {
  readonly row: MemoryEntry;
  readonly live: MemoryEntry | undefined;
}

const withLifeOf = (live: MemoryEntry, row: MemoryEntry): MemoryEntry => ({
  ...row,
  halfLifeDays: live.halfLifeDays,
  strength: live.strength,
});

/** Sleep's writes without each new merge whose source went while sleep ran; the sources left keep
 * their half-life. */
export function withoutLostMerges<W extends PlannedMerge>(
  db: DatabaseSyncLike,
  writes: readonly (readonly W[])[],
  loaded: LoadedRows | undefined,
): readonly (readonly W[])[] {
  const merges = writes
    .flat()
    .filter(({ row, live }) => !live && row.source === 'consolidation')
    .map(({ row }) => row);
  const wanted = merges.flatMap((row) => row.parents).filter((id) => loaded?.get(id));
  if (wanted.length === 0) return writes;
  // SAFETY: the one selected column is TEXT.
  const here = cachedStatement(
    db,
    'SELECT id FROM memories WHERE id IN (SELECT value FROM json_each(?))',
  ).all(JSON.stringify(wanted)) as Array<{ id: string }>;
  const present = new Set(here.map((row) => row.id));
  const missing = new Set(wanted.filter((id) => !present.has(id)));
  const lost = merges.filter((row) => row.parents.some((id) => missing.has(id)));
  if (lost.length === 0) return writes;
  const lostIds = new Set(lost.map((row) => row.id));
  const left = new Set(lost.flatMap((row) => row.parents));
  return writes.map((list) =>
    list
      .filter(({ row }) => !lostIds.has(row.id))
      .map((write) =>
        write.live && left.has(write.row.id)
          ? { ...write, row: withLifeOf(write.live, write.row) }
          : write,
      ),
  );
}
