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
      if (!merge) markForgotten(db, { tenantId, row: removed, right: change.restored });
    }
    return { ...change, alongside };
  });
  purgeMirrorBestEffort(files.hippoRoot, { id: done.newId, isRaw: false, logPrefix: 'undo' });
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

const fadedRows = (db: Db, tenantId: string, ids: string[]) =>
  [...dormantSnapshotsByIds(db, tenantId, ids).values()].map((row) => row.entry);

/** The caller has checked the rights on these rows. */
function refuseFaded(db: Db, tenantId: string, ids: string[]): void {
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
  checkRights(target, [row, ...sources.values(), ...fadedRows(db, tenantId, parents)]);
  if (isQuarantineScope(row.scope)) refuseHeld(db, row);
  const later = laterMerge(db, target, id);
  const pin = "SELECT 1 FROM audit_log WHERE tenant_id = ? AND target_id = ? AND op = 'pin'";
  const pinned = db.prepare(pin).get(tenantId, id);
  if (isPersonsRow(row) || isOutOfDate(row) || pinned) {
    const way = `To remove it all the same, run \`hippo forget ${id}\`: its sources stay.`;
    refuse(`Someone pinned or edited ${id}, or it was marked out of date. ${way}`);
  }
  if (later) refuse(later);
  refuseFaded(db, tenantId, parents);
  const lost = parents.find((one) => !sources.has(one) && !heldByTwin(db, tenantId, one));
  if (lost) {
    refuse(`${lost} is gone for good and no memory holds its text, so ${id} may be the only copy.`);
  }
  for (const source of sources.values()) {
    const days = Math.ceil((source.halfLifeDays + 1) / MERGE_SOURCE_HALF_LIFE_FACTOR);
    restore(db, target, { ...source, halfLifeDays: Math.max(days, row.halfLifeDays) });
  }
  const oldIds = parents.filter((id) => sources.has(id));
  return { kind: 'merge' as const, oldIds, newId: id, removed: row, restored: undefined };
}

function restore(db: Db, { tenantId, actor }: Target, row: Note): void {
  upsertEntryRow(db, row);
  if (row.dagParentId) markSummaryDirtyInTx(db, { tenantId, actor, summaryId: row.dagParentId });
  markMirrorsDue(db, [row.id]);
}

function replacement(db: Db, target: Target, asked: Note | null) {
  const { tenantId, id } = target;
  const latest = db
    .prepare(`SELECT id, target_id, metadata_json FROM audit_log
    WHERE tenant_id = ? AND op = 'supersede' AND target_id IS NOT NULL
      AND (target_id = ? OR json_extract(metadata_json, '$.newId') = ?)
      AND id NOT IN (SELECT metadata_json ->> 'reversed' FROM audit_log
        WHERE tenant_id = ? AND op = 'remember' AND metadata_json ->> 'reversed' IS NOT NULL)
    ORDER BY id DESC LIMIT 1`)
    .get(tenantId, id, id, tenantId) as
    | { id: number; target_id: string; metadata_json: string }
    | undefined;
  const site = { table: 'audit_log', column: 'metadata_json', id: latest?.id ?? 0 };
  const log = latest && parseStoredObject(site, latest.metadata_json);
  const newId = isJsonString(log?.newId) ? log.newId : undefined;
  const facts = isJsonObject(log?.facts) ? log.facts : {};
  const ids = latest ? [latest.target_id, newId ?? id, ...Object.keys(facts)] : [];
  const live = readEntriesByIds(db, [id, ...ids], tenantId);
  checkRights(target, [...live.values(), ...fadedRows(db, tenantId, ids)]);
  const old = latest && live.get(latest.target_id);
  if (latest && log && newId && old?.supersededBy === newId) {
    return { old, removed: live.get(newId) ?? null, newId, facts, live, log, at: latest.id };
  }
  // Bringing back a text that was forgotten under the new id is no way out.
  const forgotten =
    log?.sameText && !live.has(newId ?? id) && !hasDormantRow(db, tenantId, newId ?? id);
  if (
    latest &&
    !old &&
    log?.byPerson === true &&
    !forgotten &&
    hasDormantRow(db, tenantId, latest.target_id)
  ) {
    // The new note first: a restore of the old one drops its link to a note that is still faded.
    refuseFaded(db, tenantId, [newId ?? id, latest.target_id]);
  }
  if (!asked && !old) throw notFound(id);
  if (asked && isReplacedByDecision(asked)) {
    refuse(
      `${id} was replaced by a decision or another record, and this command cannot take that back.`,
      id,
    );
  }
  if (asked?.supersededBy != null) refuse(NO_RECORD, id);
  refuse(`Nothing to take back: ${id} was not replaced, and no memory that it replaced is left.`);
}

function undoNote(db: Db, target: Target, asked: Note | null) {
  const change = replacement(db, target, asked);
  const held = checkChange(db, target, change);
  const { old, removed, newId, facts, at } = change;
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
  return { kind: 'replacement' as const, oldIds: [old.id], newId, removed, restored: old };
}

/** The old note and its facts come first: a forget of the new note cannot help with what stands there. */
function checkChange(db: Db, target: Target, change: ReturnType<typeof replacement>): Note[] {
  const { old, removed, newId, facts, live, log, at } = change;
  const { tenantId } = target;
  const later = laterMerge(db, target, newId);
  if (log.byPerson !== true) refuse(NO_RECORD, old.id);
  if (log.again) {
    refuse(`${old.id} had been replaced once before that, so it would not be current.`, old.id);
  }
  const changes = changedSince(db, tenantId, at, [newId, ...live.keys()]);
  const changed = changes.find((r) => r.target_id !== newId)?.target_id;
  if (changed) refuse(`${changed} was changed since.`, old.id);
  const held = Object.keys(facts).flatMap((key) => live.get(key) ?? []);
  try {
    for (const row of [old, ...held]) refuseRejectedText(db, { ...row, entryId: row.id });
  } catch (err) {
    if (err instanceof RejectedValueError) refuse(`${err.entryId} was rejected.`, old.id);
    throw err;
  }
  refuseFaded(db, tenantId, Object.keys(facts));
  if (removed?.supersededBy != null || changes.some((r) => r.op === 'supersede')) {
    const why = `${newId} was replaced again.`;
    if (removed) refuse(`${why} To go on, run ${undo(newId)} first.`);
    refuse(why, old.id);
  }
  if (later) refuse(later);
  // With the same text in both, forgetting the new row also bars the old one, so that is no way out.
  const spare = log.sameText ? null : removed;
  const lastCopy = removed !== null && holdsLastCopy(db, tenantId, newId);
  if (removed && changes.length) {
    refuse(`${newId} was changed since.`, old.id, lastCopy ? null : spare);
  }
  refuseFaded(db, tenantId, [newId]);
  if (!removed && log.sameText) refuse('That would restore the text you forgot.', old.id);
  if (lastCopy) refuse(`Sleep kept ${newId} in place of a duplicate.`, old.id, spare);
  return held;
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
    (op <> 'remember' OR coalesce(metadata_json ->> 'reversed', metadata_json ->> 'outcome',
      metadata_json ->> 'approvedMerge') IS NULL)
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

/** Whether a live note took this id's text when sleep dropped it as a duplicate, directly or in turn. */
function heldByTwin(db: Db, tenantId: string, id: string): boolean {
  const sql = `WITH RECURSIVE kept(id) AS (VALUES (?) UNION
      SELECT substr(a.metadata_json ->> 'reason', length('dedup: duplicate of ') + 1)
      FROM audit_log a JOIN kept ON a.target_id = kept.id
      WHERE a.tenant_id = ? AND a.op = 'forget' AND a.metadata_json ->> 'reason' LIKE 'dedup: duplicate of %')
    SELECT 1 FROM kept JOIN memories m ON m.id = kept.id WHERE m.tenant_id = ?`;
  return db.prepare(sql).get(id, tenantId, tenantId) !== undefined;
}
