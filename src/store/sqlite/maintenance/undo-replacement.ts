import { ConflictError } from '../../../base/errors/api-errors.js';
import { CONFIDENCE_LEVELS, type MemoryEntry as Note } from '../../../base/memory/entry.js';
import { isOutOfDate, SUPERSEDED_TAG } from '../../../base/memory/stale-mark.js';
import type { EntryRemoval as Target, UndoneReplacement } from '../../../base/ports/store.js';
import { isPersonsRow } from '../../../base/records/merge-undo.js';
import { readerMayChange, targetReader } from '../../../base/scope/recall-scope.js';
import {
  isJsonNumber,
  isJsonObject,
  knownOption,
  type JsonValue,
} from '../../../base/util/json.js';
import { parseStoredObject } from '../../../base/util/stored-json.js';
import { withWriteScope, type DatabaseSyncLike as Db } from '../../../db/index.js';
import { markMirrorsDue } from '../../../db/due-mirrors.js';
import { appendAuditEvents } from '../audit/audit.js';
import { deleteEntryCore } from '../entries/delete-and-batch.js';
import { readEntriesByIds, readEntry } from '../entries/entry-reads.js';
import { upsertEntryRow } from '../entries/entry-row.js';
import { notFound } from '../entries/entry-writes.js';
import { derivedRows } from '../entries/merge-sources.js';
import { markSummaryDirtyInTx } from '../entries/summary-dirty.js';
import { deferDueMirrors } from '../folder-files/due-mirrors.js';
import { purgeMirrorBestEffort } from '../folder-files/mirrors.js';
import { markForgotten } from '../review/forgotten.js';
import { refuseRejectedText } from '../review/rejection.js';
import type { StoreFiles } from '../runtime/open.js';

/** Takes back the newest replacement that a person made, while both notes stand as it left them. In
 * every other case it changes nothing. */
export function undoReplacement(db: Db, files: StoreFiles, target: Target): UndoneReplacement {
  const { tenantId, actor, ownScope } = target;
  const done = withWriteScope(db, 'undo_replacement', () => {
    const { old, next, facts, at } = standingPair(db, target);
    for (const row of [{ ...old, supersededBy: null }, ...facts]) restore(db, target, row);
    const alongside: Note[] = [];
    // The usual best-effort audit would let a failed log write commit the deletion.
    const opts = { actor, ownScope, alongside, suppressForgetAudit: true };
    deleteEntryCore(db, next.id, tenantId, opts);
    const reason = `undo: replaced ${old.id}`;
    appendAuditEvents(db, [
      { tenantId, actor, op: 'remember', targetId: old.id, metadata: { reversed: at } },
      { tenantId, actor, op: 'forget', targetId: next.id, metadata: { reason } },
    ]);
    markForgotten(db, { tenantId, row: next, right: old });
    return { old, removed: next, alongside };
  });
  purgeMirrorBestEffort(files.hippoRoot, { id: done.removed.id, isRaw: false, logPrefix: 'undo' });
  deferDueMirrors(files);
  return done;
}

/** `oldId` is given when its text is still there to copy. */
function refuse(why: string, oldId?: string): never {
  const way = `To use the old text again, copy it from \`hippo inspect ${oldId}\` into \`hippo remember "<text>"\`.`;
  throw new ConflictError(oldId ? `${why} ${way}` : why);
}

function restore(db: Db, { tenantId, actor }: Target, row: Note): void {
  // An unchanged text passes the write's own check, so a rejected one is refused here.
  refuseRejectedText(db, { ...row, entryId: row.id });
  upsertEntryRow(db, row);
  if (row.dagParentId) markSummaryDirtyInTx(db, { tenantId, actor, summaryId: row.dagParentId });
  markMirrorsDue(db, [row.id]);
}

/** The newest record that names this id and whose old note still points at the new one. */
function newestRecord(db: Db, { tenantId, id }: Target) {
  const found = db
    .prepare(`SELECT a.id AS at, a.target_id AS oldId, m.superseded_by AS newId, a.metadata_json
    FROM audit_log a JOIN memories m ON m.id = a.target_id AND m.tenant_id = a.tenant_id
    WHERE a.tenant_id = ? AND a.op = 'supersede'
      AND (a.target_id = ? OR a.metadata_json ->> 'newId' = ?)
      AND m.superseded_by = a.metadata_json ->> 'newId' AND a.metadata_json ->> 'byPerson' = 1
    ORDER BY a.id DESC LIMIT 1`)
    .get(tenantId, id, id) as
    | { at: number; oldId: string; newId: string; metadata_json: string }
    | undefined;
  if (!found) return undefined;
  const site = { table: 'audit_log', column: 'metadata_json', id: found.at };
  const facts = parseStoredObject(site, found.metadata_json)?.facts;
  return { ...found, staled: isJsonObject(facts) ? facts : {} };
}

function standingPair(db: Db, target: Target) {
  const { tenantId, id } = target;
  const record = newestRecord(db, target);
  const named = record ? [record.oldId, record.newId, ...Object.keys(record.staled)] : [];
  const rows = readEntriesByIds(db, [id, ...named], tenantId);
  const reader = targetReader(target);
  for (const row of rows.values()) if (!readerMayChange(reader, row)) throw notFound(id);
  const old = record && rows.get(record.oldId);
  if (!record || !old) {
    const asked = rows.get(id);
    if (!asked) throw notFound(id);
    const hidden = asked.supersededBy == null ? undefined : id;
    refuse(`hippo has no replacement of ${id} that you made and can take back.`, hidden);
  }
  const { newId, at, staled } = record;
  const next = rows.get(newId);
  if (!next) refuse(`${newId} is not here any more.`, old.id);
  if (next.supersededBy != null) refuseReplaced(db, target, newId, old.id);
  const changed = changedSince(db, tenantId, at, [...rows.keys()]);
  if (changed) refuse(`${changed} was changed since.`, old.id);
  if (holdsLastCopy(db, tenantId, newId)) {
    refuse(`Sleep kept ${newId} in place of a duplicate.`, old.id);
  }
  const touched = touchedFact(db, target, newId);
  if (touched) refuse(`${touched} was changed since.`, old.id);
  const facts = Object.entries(staled).flatMap(([key, was]) => {
    const fact = rows.get(key);
    return fact ? [factBefore(fact, was, old.id)] : [];
  });
  return { old, next, facts, at };
}

/** Names the newer undo only while it can run: a person made that replacement and its note is here. */
function refuseReplaced(db: Db, target: Target, id: string, oldId: string): never {
  const later = newestRecord(db, { ...target, id });
  if (later?.oldId === id && readEntry(db, later.newId, target.tenantId)) {
    refuse(`${id} was replaced too. Run \`hippo supersede --undo ${id}\` first.`);
  }
  refuse(`${id} was replaced since, so this can no longer be taken back.`, oldId);
}

/** A fact read out of the new note goes with it, so one that a person touched stops the undo. */
function touchedFact(db: Db, target: Target, newId: string): string | undefined {
  const { tenantId, actor, ownScope } = target;
  const pin = db.prepare(
    "SELECT 1 FROM audit_log WHERE tenant_id = ? AND target_id = ? AND op = 'pin'",
  );
  const { facts } = derivedRows(db, { tenantId, actor, ownScope, ids: [newId] });
  const touched = facts.find(
    (fact) =>
      isPersonsRow(fact) ||
      isOutOfDate(fact) ||
      fact.supersededBy != null ||
      pin.get(tenantId, fact.id) !== undefined,
  );
  return touched?.id;
}

/** The fact before the replacement marked it stale, with the life that a recall gave it since. */
function factBefore(fact: Note, was: JsonValue, oldId: string): Note {
  const [tier, days] = Array.isArray(was) ? was : [];
  const confidence = knownOption(CONFIDENCE_LEVELS, tier);
  if (!confidence || !isJsonNumber(days)) refuse(`Missing values for ${fact.id}.`, oldId);
  const gain = Math.max(0, fact.halfLifeDays - Math.max(1, Math.floor(days / 2)));
  const tags = fact.tags.filter((tag) => tag !== SUPERSEDED_TAG);
  return { ...fact, confidence, halfLifeDays: days + gain, tags };
}

/** The first of these rows that something other than a recall or an outcome wrote since. A later
 * replacement that was itself taken back does not count. */
function changedSince(db: Db, tenantId: string, at: number, ids: string[]): string | undefined {
  const row = db
    .prepare(`SELECT target_id FROM audit_log a WHERE tenant_id = ? AND id > ?
      AND target_id IN (SELECT value FROM json_each(?))
      AND op NOT LIKE 'recall%'
      AND op NOT IN ('outcome','promote','summary_marked_dirty','summary_marked_clean','summary_rebuilt')
      AND coalesce(metadata_json ->> 'outcome', metadata_json ->> 'reversed') IS NULL
      AND NOT EXISTS (SELECT 1 FROM audit_log r WHERE r.tenant_id = a.tenant_id AND r.op = 'remember'
        AND r.target_id = a.target_id AND r.metadata_json ->> 'reversed' = a.id)
    ORDER BY id LIMIT 1`)
    .get(tenantId, at, JSON.stringify(ids)) as { target_id: string } | undefined;
  return row?.target_id;
}

function holdsLastCopy(db: Db, tenantId: string, id: string): boolean {
  const reason = JSON.stringify({ reason: `dedup: duplicate of ${id}` });
  const sql = "SELECT 1 FROM audit_log WHERE tenant_id = ? AND op = 'forget' AND metadata_json = ?";
  return db.prepare(sql).get(tenantId, reason) !== undefined;
}
