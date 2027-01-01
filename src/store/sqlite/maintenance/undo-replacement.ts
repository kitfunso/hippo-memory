import { ConflictError, RejectedValueError } from '../../../base/errors/api-errors.js';
import { CONFIDENCE_LEVELS, type MemoryEntry as Note } from '../../../base/memory/entry.js';
import { isSuperseded } from '../../../base/memory/liveness.js';
import { MERGE_SOURCE_HALF_LIFE_FACTOR } from '../../../base/memory/merged-row.js';
import {
  isOutOfDate,
  isReplacedByDecision,
  SUPERSEDED_TAG,
} from '../../../base/memory/stale-mark.js';
import type { EntryRemoval as Target, UndoneReplacement } from '../../../base/ports/store.js';
import { isPersonsRow } from '../../../base/records/merge-undo.js';
import {
  isQuarantineScope,
  readerMayChange,
  targetReader,
} from '../../../base/scope/recall-scope.js';
import { isJsonNumber, isJsonObject, isJsonString, knownOption } from '../../../base/util/json.js';
import { parseStoredObject } from '../../../base/util/stored-json.js';
import { withWriteScope, type DatabaseSyncLike as Db } from '../../../db/index.js';
import { markMirrorsDue } from '../../../db/due-mirrors.js';
import { appendAuditEvents } from '../audit/audit.js';
import { dormantSnapshotsByIds, hasDormantRow } from '../dormant/dormant-rows.js';
import { deleteEntryCore } from '../entries/delete-and-batch.js';
import { readEntry, readEntriesByIds } from '../entries/entry-reads.js';
import { upsertEntryRow } from '../entries/entry-row.js';
import { notFound } from '../entries/entry-writes.js';
import { mergedNaming } from '../entries/merge-sources.js';
import { markSummaryDirtyInTx } from '../entries/summary-dirty.js';
import { deferDueMirrors } from '../folder-files/due-mirrors.js';
import { purgeMirrorBestEffort } from '../folder-files/mirrors.js';
import { markForgotten } from '../review/forgotten.js';
import { refuseRejectedText } from '../review/rejection.js';
import type { StoreFiles } from '../runtime/open.js';

/** Checks the whole change under the write lock before restoring any row. */
export function undoReplacement(db: Db, files: StoreFiles, target: Target): UndoneReplacement {
  const { id, tenantId, actor, ownScope } = target;
  const done = withWriteScope(db, 'undo_replacement', () => {
    const asked = readEntry(db, id, tenantId);
    const merge =
      asked?.source === 'consolidation' && asked.parents.length && asked.supersededBy == null;
    const change = merge ? undoMerge(db, target, asked) : undoNote(db, target, asked);
    const { newId, removed, oldIds } = change;
    const alongside: Note[] = [];
    if (removed) {
      // The usual best-effort audit would let a failed log write commit the deletion.
      const opts = { actor, ownScope, alongside, suppressForgetAudit: true };
      deleteEntryCore(db, newId, tenantId, opts);
      const action = merge ? 'merged' : 'replaced';
      const metadata = { reason: `undo: ${action} ${oldIds.join()}` };
      appendAuditEvents(db, [{ tenantId, actor, op: 'forget', targetId: newId, metadata }]);
      // The words of a merge are those of its sources, which stay, so only a wrong text is marked.
      if (!merge) markForgotten(db, { tenantId, row: removed });
    }
    return { ...change, alongside };
  });
  // Only a note that went loses its file: a close leaves the new one where it is.
  if (done.removed) {
    purgeMirrorBestEffort(files.hippoRoot, { id: done.newId, isRaw: false, logPrefix: 'undo' });
  }
  deferDueMirrors(files);
  return done;
}

function checkRights(target: Target, rows: Iterable<Note>): void {
  const reader = targetReader(target);
  for (const row of rows) if (!readerMayChange(reader, row)) throw notFound(target.id);
}

function refuse(text: string, old?: string, next?: Note | null): never {
  if (next && old && !next.source.startsWith('import:')) {
    const way = `If you do not need ${next.id}, run \`hippo forget ${next.id}\`, then ${undo(old)}.`;
    throw new ConflictError(`${text} ${way}`);
  }
  throw new ConflictError(old ? `${text} \`hippo inspect ${old}\` shows the old text.` : text);
}

const NO_RECORD = 'hippo has no record of that replacement.';

const undo = (id: string) => `\`hippo supersede --undo ${id}\``;

function laterMerge(db: Db, target: Target, id: string): string | undefined {
  const merges = mergedNaming(db, target.tenantId, [id]);
  checkRights(target, merges.values());
  // A held merge goes with the note, unless a reviewer reworded it and so superseded it.
  const later = [...merges.values()].find((m) => !isQuarantineScope(m.scope) || isSuperseded(m));
  if (later && isQuarantineScope(later.scope)) {
    return `Sleep merged ${id} into ${later.id}, and a reviewer put other words in its place.`;
  }
  if (later) return `Sleep merged ${id} into ${later.id}. Please run ${undo(later.id)} first.`;
}

function checkDormant(db: Db, target: Target, ids: string[]): void {
  const { tenantId } = target;
  const faded = dormantSnapshotsByIds(db, tenantId, ids);
  checkRights(
    target,
    [...faded.values()].map((row) => row.entry),
  );
  const id = ids.find((one) => hasDormantRow(db, tenantId, one));
  if (id) refuse(`${id} faded since. Run \`hippo dormant restore ${id}\` first.`);
}

/** Sleep shortens the sources only once a merge is approved, so there is nothing to give back. */
function refuseHeld(db: Db, { id, tenantId }: Note): never {
  const sql = 'SELECT status FROM memory_quarantine WHERE tenant_id = ? AND memory_id = ?';
  // SAFETY: the SQL above selects this one column.
  const review = db.prepare(sql).get(tenantId, id) as { status: string } | undefined;
  if (review?.status === 'rejected') {
    refuse(`${id} was rejected in review, so its sources never changed. You need no undo.`);
  }
  const way = `If you do not want it, run \`hippo quarantine reject ${id}\`.`;
  refuse(`${id} waits for review, so its sources did not change yet. ${way}`);
}

function undoMerge(db: Db, target: Target, row: Note) {
  const { id, tenantId, parents } = row;
  const sources = readEntriesByIds(db, parents, tenantId);
  checkRights(target, [row, ...sources.values()]);
  if (isQuarantineScope(row.scope)) refuseHeld(db, row);
  const later = laterMerge(db, target, id);
  const pin = "SELECT 1 FROM audit_log WHERE tenant_id = ? AND target_id = ? AND op = 'pin'";
  const pinned = db.prepare(pin).get(tenantId, id);
  if (isPersonsRow(row) || isOutOfDate(row) || pinned) {
    const way = `To remove it all the same, run \`hippo forget ${id}\`: its sources stay.`;
    refuse(`Someone pinned or edited ${id}, or it was marked out of date. ${way}`);
  }
  if (later) refuse(later);
  checkDormant(db, target, parents);
  for (const source of sources.values()) {
    const days = Math.ceil((source.halfLifeDays + 1) / MERGE_SOURCE_HALF_LIFE_FACTOR);
    restore(db, target, { ...source, halfLifeDays: Math.max(days, row.halfLifeDays) });
  }
  const oldIds = parents.filter((id) => sources.has(id));
  return { kind: 'merge' as const, oldIds, newId: id, removed: row };
}

function restore(db: Db, { tenantId, actor }: Target, row: Note): void {
  upsertEntryRow(db, row);
  if (row.dagParentId) markSummaryDirtyInTx(db, { tenantId, actor, summaryId: row.dagParentId });
  markMirrorsDue(db, [row.id]);
}

// A close comes back by its old id alone, so a note hippo once closed is no longer matched as the
// newer side of somebody's replacement. A row already taken back sorts last.
const LATEST_SQL = `SELECT id, target_id, metadata_json FROM audit_log
  WHERE tenant_id = ?1 AND op = 'supersede' AND target_id IS NOT NULL
    AND (target_id = ?2 OR (json_extract(metadata_json, '$.newId') = ?2
      AND json_extract(metadata_json, '$.by') IS NULL
      AND NOT EXISTS (SELECT 1 FROM audit_log c WHERE c.tenant_id = ?1 AND c.op = 'supersede'
        AND c.target_id = ?2 AND json_extract(c.metadata_json, '$.by') IS NOT NULL)))
  ORDER BY id IN (SELECT metadata_json ->> 'reversed' FROM audit_log
    WHERE tenant_id = ?1 AND op = 'remember' AND metadata_json ->> 'reversed' IS NOT NULL), id DESC
  LIMIT 1`;

const STILL_CLOSED_SQL = `SELECT m.id FROM audit_log a
  JOIN memories m ON m.id = a.target_id AND m.tenant_id = a.tenant_id AND m.superseded_by = ?1
  WHERE a.tenant_id = ?2 AND a.op = 'supersede' AND a.metadata_json ->> 'newId' = ?1
    AND a.metadata_json ->> 'by' = 'small-model'
  ORDER BY a.id DESC LIMIT 1`;

/** Stops a step that would leave a note closed for `newId` with no way named to open it. */
function refuseWhileItCloses(db: Db, target: Target, newId: string): void {
  // SAFETY: the SQL above selects this one column.
  const closed = db.prepare(STILL_CLOSED_SQL).get(newId, target.tenantId) as
    | { id: string }
    | undefined;
  if (!closed) return;
  checkRights(target, readEntriesByIds(db, [closed.id], target.tenantId).values());
  refuse(`${newId} replaced ${closed.id}, which hippo closed. Run ${undo(closed.id)}.`);
}

function latestReplacement(db: Db, { tenantId, id }: Target) {
  const latest = db.prepare(LATEST_SQL).get(tenantId, id) as
    | { id: number; target_id: string; metadata_json: string }
    | undefined;
  const site = { table: 'audit_log', column: 'metadata_json', id: latest?.id ?? 0 };
  return { latest, log: latest && parseStoredObject(site, latest.metadata_json) };
}

/** Says why the id names nothing to take back. */
function refuseNothing(db: Db, target: Target, asked: Note | null, matched: boolean): never {
  const { id } = target;
  if (!matched) refuseWhileItCloses(db, target, id);
  if (asked && isReplacedByDecision(asked)) {
    const why = `${id} was replaced by a decision or another record, and this command cannot take that back.`;
    refuse(why, id);
  }
  if (asked?.supersededBy != null) refuse(NO_RECORD, id);
  refuse(`Nothing to take back: ${id} was not replaced, and no memory that it replaced is left.`);
}

function refuseOpen(id: string): never {
  const way = `To take back a replacement by ${id}, give the id of the note it replaced.`;
  refuse(`Nothing to take back: ${id} is open already. ${way}`);
}

function replacement(db: Db, target: Target, asked: Note | null) {
  const { tenantId, id } = target;
  const { latest, log } = latestReplacement(db, target);
  const closed = log?.by === 'small-model';
  const newId = isJsonString(log?.newId) ? log.newId : undefined;
  const facts = isJsonObject(log?.facts) ? log.facts : {};
  const ids = [id, latest?.target_id ?? id, newId ?? id, ...Object.keys(facts)];
  const live = readEntriesByIds(db, ids, tenantId);
  // A close left the new note alone, so taking it back needs no right to that note.
  checkRights(
    target,
    [...live.values()].filter((row) => !closed || row.id !== newId),
  );
  const old = latest && live.get(latest.target_id);
  // Bringing back a text that was forgotten under the new id is no way out.
  const forgotten = log?.sameText && !live.has(newId ?? id);
  const faded = latest && !old && hasDormantRow(db, tenantId, latest.target_id);
  if (faded && log?.byPerson === true && !forgotten) {
    checkDormant(db, target, [newId ?? id, latest.target_id]);
  }
  if (faded && closed) checkDormant(db, target, [latest.target_id]);
  if (!asked && !old) throw notFound(id);
  if (closed && old && old.supersededBy == null) refuseOpen(old.id);
  if (!latest || !log || !old || !newId || old.supersededBy !== newId) {
    refuseNothing(db, target, asked, latest !== undefined);
  }
  const removed = closed ? null : (live.get(newId) ?? null);
  return { old, removed, newId, facts, live, log, at: latest.id, closed };
}

function undoNote(db: Db, target: Target, asked: Note | null) {
  const change = replacement(db, target, asked);
  const { old, removed, newId, facts, live, at, closed } = change;
  // A close changed no other note, so nothing done to one since stands in its way.
  if (!closed) checkChange(db, target, change);
  // A fact changed since the close is left as it is; the rest get back what they held.
  const since = closed ? changedSince(db, old.tenantId, at, Object.keys(facts)) : [];
  const changed = new Set(since.map((row) => row.target_id));
  const marked = Object.keys(facts).filter((key) => !changed.has(key));
  const held = marked.flatMap((key) => live.get(key) ?? []);
  try {
    for (const row of [old, ...held]) refuseRejectedText(db, { ...row, entryId: row.id });
  } catch (err) {
    if (err instanceof RejectedValueError) refuse(`${err.entryId} was rejected.`, old.id);
    throw err;
  }
  restore(db, target, { ...old, supersededBy: null });
  for (const fact of held) {
    const pair = facts[fact.id];
    const [tier, days] = Array.isArray(pair) ? pair : [];
    const confidence = knownOption(CONFIDENCE_LEVELS, tier);
    if (!confidence || !isJsonNumber(days)) refuse(`Missing values for ${fact.id}.`, old.id);
    const gain = Math.max(0, fact.halfLifeDays - Math.max(1, Math.floor(days / 2)));
    const tags = fact.tags.filter((tag) => tag !== SUPERSEDED_TAG);
    restore(db, target, { ...fact, confidence, halfLifeDays: days + gain, tags });
  }
  const { tenantId, actor } = target;
  const metadata = { reversed: at };
  appendAuditEvents(db, [{ tenantId, actor, op: 'remember', targetId: old.id, metadata }]);
  const kind = closed ? ('close' as const) : ('replacement' as const);
  return { kind, oldIds: [old.id], newId, removed, restored: old };
}

function checkChange(db: Db, target: Target, change: ReturnType<typeof replacement>) {
  const { old, removed, newId, facts, live, log, at } = change;
  const later = laterMerge(db, target, newId);
  if (log.byPerson !== true) refuse(NO_RECORD, old.id);
  if (removed) refuseWhileItCloses(db, target, newId);
  if (log.again) {
    refuse(`${old.id} had been replaced once before that, so it would not be current.`, old.id);
  }
  const changes = changedSince(db, old.tenantId, at, [newId, ...live.keys()]);
  const replaced = changes.some((r) => r.target_id === newId && r.op === 'supersede');
  if (removed?.supersededBy != null || replaced) {
    const why = `${newId} was replaced again.`;
    if (removed) refuse(`${why} To go on, run ${undo(newId)} first.`);
    refuse(why, old.id);
  }
  if (later) refuse(later);
  const changed = changes.find((r) => removed || r.target_id !== newId)?.target_id;
  // With the same text in both, forgetting the new row also bars the old one, so that is no way out.
  const spare = log.sameText ? null : removed;
  if (changed) refuse(`${changed} was changed since.`, old.id, changed === newId ? spare : null);
  checkDormant(db, target, [newId, ...Object.keys(facts)]);
  if (!removed && log.sameText) refuse('That would restore the text you forgot.', old.id);
  if (removed && holdsLastCopy(db, old.tenantId, newId)) {
    refuse(`Sleep kept ${newId} in place of a duplicate.`, old.id, spare);
  }
}

// Cancel only the exact supersede its remember row reversed. An earlier edit still counts.
// A dormant restore is no change, nor is the remember row that it writes just before its own.
function changedSince(db: Db, tenantId: string, at: number, ids: string[]) {
  return db
    .prepare(`WITH later AS (
    SELECT id, target_id, op, metadata_json FROM audit_log WHERE tenant_id = ? AND id > ?
      AND target_id IN (SELECT value FROM json_each(?))
      AND op NOT LIKE 'recall%'
      AND op NOT IN ('outcome','promote','summary_marked_dirty','summary_marked_clean','summary_rebuilt')
  )
  SELECT target_id, op FROM later WHERE
    (op <> 'remember' OR (metadata_json ->> 'reversed' IS NULL AND metadata_json ->> 'outcome' IS NULL))
    AND id NOT IN (SELECT metadata_json ->> 'reversed' FROM later
      WHERE op = 'remember' AND metadata_json ->> 'reversed' IS NOT NULL)
    AND op <> 'dormant_restore'
    AND id NOT IN (SELECT max(r.id) FROM later d JOIN later r ON r.target_id = d.target_id
      AND r.op = 'remember' AND r.id < d.id WHERE d.op = 'dormant_restore' GROUP BY d.id)
  ORDER BY id`)
    .all(tenantId, at, JSON.stringify(ids)) as Array<{ target_id: string; op: string }>;
}

function holdsLastCopy(db: Db, tenantId: string, id: string): boolean {
  const reason = JSON.stringify({ reason: `dedup: duplicate of ${id}` });
  const sql = "SELECT 1 FROM audit_log WHERE tenant_id = ? AND op = 'forget' AND metadata_json = ?";
  return db.prepare(sql).get(tenantId, reason) !== undefined;
}
