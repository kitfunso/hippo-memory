// Takes a recorded write back in one transaction, and never over a value written since.
import { isDeepStrictEqual } from 'node:util';
import { withWriteScope, type DatabaseSyncLike } from '../../../db/index.js';
import type { Cell, Change, Row, UndoResult } from '../../../base/ports/store/undo.js';
import type { ForgottenCheck } from '../../../base/ports/store/rejections.js';
import { audit } from '../audit/audit-event.js';
import { deferDueMirrors } from '../folder-files/due-mirrors.js';
import { markMirrorsDue } from '../../../db/due-mirrors.js';
import { replaceFtsRows } from '../entries/entry-row.js';
import { updateStatsUnlessBusy } from '../entries/index-and-stats.js';
import type { StoreFiles } from '../runtime/open.js';
import { memoryIdOrNull } from '../../../base/memory/memory-id.js';
import { MARK } from '../../../base/records/person-name.js';
import { tombstoneDigest } from '../../../base/records/rejection-digest.js';
import { isStringValue } from '../../../base/session/capture-contract.js';
import {
  isJsonObject,
  isJsonString,
  textsIn,
  tryParseJson,
  type JsonObject,
} from '../../../base/util/json.js';
import { heldTexts } from '../../../base/util/same-text.js';
import { markGraphDirty } from '../graph/graph-queue.js';
import { forgottenAmong } from '../review/forgotten.js';
import { rejectedValues } from '../review/rejection.js';
import { liveColumns, quoted } from './change-recorder.js';
import { isNoteTable, placeOf } from './person-places.js';

// Normal use writes a note's other columns each day, so only these say it is still as made.
const NOTE_COLUMNS = ['id', 'content', 'lead_in', 'kind', 'source', 'scope', 'owner'];
// Daily work rewrites these and they hold nothing a person wrote: a newer value there is no loss.
const DAILY_COLUMNS = new Set(
  [
    'updated_at strength half_life_days last_retrieved retrieval_count confidence schema_fit',
    'dag_parent_id dag_level',
    'outcome_score outcome_positive outcome_negative conflicts_with_json duplicate_hash',
    'summary_dirty descendant_count earliest_at latest_at last_rebuilt_at rebuild_count',
  ]
    .join(' ')
    .split(' '),
);
const SQLITE_CONSTRAINT = 19;

interface Table {
  readonly name: string;
  readonly columns: readonly string[];
  readonly keys: readonly string[];
  /** The columns that show a made row is as the write left it. */
  readonly guard: readonly string[];
}

interface Run {
  readonly db: DatabaseSyncLike;
  readonly tables: Map<string, Table>;
  readonly lost: Set<string>;
  readonly tenantId: string;
  /** Whose each note is that the recorded write removed or changed. */
  readonly noteTenants: ReadonlyMap<string, Cell>;
}

function tableOf(db: DatabaseSyncLike, name: string): Table {
  const columns = liveColumns(db, name);
  const keys = columns.filter((c) => c.pk > 0).map((c) => c.name);
  const text = columns.filter((c) => c.pk > 0 || /CHAR|CLOB|TEXT/i.test(c.type)).map((c) => c.name);
  // The command stamps the archive row's clean-up time itself after the commit.
  const guard = name === 'memories' ? NOTE_COLUMNS : name === 'raw_archive' ? keys : text;
  return { name, columns: columns.map((c) => c.name), keys, guard };
}

const pick = (row: Row, names: readonly string[]): Row =>
  Object.fromEntries(names.filter((n) => n in row).map((n) => [n, row[n]]));

/** `"a" IS ? AND "b" IS ?` and its values, byte for byte whatever the column's collation. */
function matching(row: Row) {
  const names = Object.keys(row);
  const sql = names.map((n) => `${quoted(n)} IS ? COLLATE BINARY`).join(' AND ');
  return { sql, values: names.map((n) => row[n]) };
}

function holds(db: DatabaseSyncLike, table: string, row: Row): boolean {
  const where = matching(row);
  const sql = `SELECT 1 FROM ${quoted(table)} WHERE ${where.sql}`;
  return db.prepare(sql).get(...where.values) !== undefined;
}

function remove(db: DatabaseSyncLike, table: string, row: Row): number {
  const where = matching(row);
  const sql = `DELETE FROM ${quoted(table)} WHERE ${where.sql}`;
  return Number(db.prepare(sql).run(...where.values).changes);
}

function set(db: DatabaseSyncLike, table: string, key: Row, to: Row): void {
  const where = matching(key);
  const assign = Object.keys(to).map((n) => `${quoted(n)} = ?`);
  const sql = `UPDATE ${quoted(table)} SET ${assign.join()} WHERE ${where.sql}`;
  db.prepare(sql).run(...Object.values(to), ...where.values);
}

function takeMade(run: Run, table: Table, made: Row, key: Row): boolean {
  const asMade = pick(made, table.guard);
  return remove(run.db, table.name, asMade) > 0 || !holds(run.db, table.name, key);
}

function putGone(run: Run, table: Table, row: Row, key: Row): boolean {
  const { db } = run;
  if (holds(db, table.name, key)) return holds(db, table.name, pick(row, table.guard));
  const names = Object.keys(row);
  const marks = names.map(() => '?').join();
  const sql = `INSERT INTO ${quoted(table.name)} (${names.map(quoted).join()}) VALUES (${marks})`;
  db.prepare(sql).run(...Object.values(row));
  return true;
}

/** Sets back each changed column that still holds what the write put there. */
function putBefore(run: Run, table: Table, before: Row, after: Row, key: Row): boolean {
  const moved = Object.keys(after).filter((n) => !isDeepStrictEqual(before[n], after[n]));
  if (moved.length === 0) return true;
  const where = matching(key);
  const asked = moved.map(
    (n, i) =>
      `${quoted(n)} IS ? COLLATE BINARY AS a${i}, ${quoted(n)} IS ? COLLATE BINARY AS b${i}`,
  );
  const found = run.db
    .prepare(`SELECT ${asked.join()} FROM ${quoted(table.name)} WHERE ${where.sql}`)
    .get(...moved.flatMap((n) => [after[n], before[n]]), ...where.values);
  if (found === undefined) return false;
  const back = moved.filter((_, i) => Number(found[`a${i}`]) === 1);
  if (back.length > 0) {
    const was = pick({ ...after, ...pick(before, back) }, table.keys);
    set(run.db, table.name, key, pick(before, back));
    // A trigger clears the hash when the text is set, so the old hash goes in after it.
    if (back.includes('content') && 'duplicate_hash' in before) {
      set(run.db, table.name, was, pick(before, ['duplicate_hash']));
    }
  }
  const daily = (n: string) => table.name === 'memories' && DAILY_COLUMNS.has(n);
  return moved.every((n, i) => daily(n) || Number(found[`a${i}`] || found[`b${i}`]) === 1);
}

/** `row` cut to the columns the store still has; the rest are noted as lost. */
function known(run: Run, table: Table, row: Row): Row {
  for (const name of Object.keys(row)) {
    if (!table.columns.includes(name)) run.lost.add(`${table.name}.${name}`);
  }
  return pick(row, table.columns);
}

/** The write that is taken back reached the caller's rows, the host's own (`__`) in a store of one
 * company, and conflicts, whose writer leaves the tenant at its default: their note says whose. */
function isCallers(run: Run, table: string, row: Row): boolean {
  if (!('tenant_id' in row)) return true;
  const note = String(row.memory_a_id);
  const own = () =>
    run.db.prepare('SELECT tenant_id FROM memories WHERE id = ?').get(note)?.tenant_id;
  const tenant =
    table === 'memory_conflicts'
      ? (run.noteTenants.get(note) ?? own() ?? row.tenant_id)
      : row.tenant_id;
  return tenant === run.tenantId || String(tenant).startsWith('__');
}

function takeBack(run: Run, change: Change): boolean {
  let table = run.tables.get(change.table);
  if (!table) run.tables.set(change.table, (table = tableOf(run.db, change.table)));
  const row = 'made' in change ? change.made : 'gone' in change ? change.gone : change.after;
  // No table, or a key column gone: a part of a key could reach other rows.
  if (table.keys.length === 0 || !table.keys.every((n) => n in row)) return false;
  if (!isCallers(run, change.table, row)) return false;
  const key = pick(row, table.keys);
  if ('made' in change) return takeMade(run, table, known(run, table, change.made), key);
  if ('gone' in change) return putGone(run, table, known(run, table, change.gone), key);
  const before = known(run, table, change.before);
  return putBefore(run, table, before, known(run, table, change.after), key);
}

/** True for a write the schema refused, such as a trigger's RAISE or a missing parent. */
export function refused<E>(error: E): boolean {
  if (!(error instanceof Error) || !('errcode' in error)) return false;
  return (Number(error.errcode) & 0xff) === SQLITE_CONSTRAINT;
}

/** The row that says what stood in the store before `change`. */
const rowBefore = (change: Change): Row =>
  'made' in change ? change.made : 'gone' in change ? change.gone : change.before;

/** True for a row outside the notes that the write took a name or an id out of. */
function isRecordChange(change: Change): boolean {
  if (isNoteTable(change.table)) return false;
  const cut = (column: string) => (placeOf(change.table, column) ?? 'stays') !== 'stays';
  if (!('after' in change)) return 'gone' in change && change.table === 'raw_archive';
  const { before, after } = change;
  return Object.keys(before).some((n) => cut(n) && !isDeepStrictEqual(before[n], after[n]));
}

/** Who saved a note, as a live row or the copy of a faded one says it. */
function saver(row: Row) {
  const copy = tryParseJson(String(row.entry_json));
  const { owner, source } = isJsonObject(copy) ? copy : row;
  return [owner, source];
}

const isOwnerChange = (change: Change): boolean =>
  isNoteTable(change.table) &&
  'after' in change &&
  !isDeepStrictEqual(saver(change.before), saver(change.after));

function placement({ scope, origin_project }: Row | JsonObject) {
  return {
    scope: isStringValue(scope) ? scope : null,
    originProject: isStringValue(origin_project) ? origin_project : null,
  };
}

function noteText(row: Row) {
  const copy = isStringValue(row.entry_json) ? tryParseJson(row.entry_json) : undefined;
  const note = isJsonObject(copy) ? copy : row;
  const { content, lead_in, source } = note;
  if (!isStringValue(content)) return undefined;
  return {
    content,
    leadIn: isStringValue(lead_in) ? lead_in : null,
    source: isStringValue(source) ? source : '',
    ...placement(note),
  };
}

function textsToRestore(change: Change): ForgottenCheck['row'][] {
  if ('made' in change || isRefusal(change)) return [];
  const before = rowBefore(change);
  if (!isNoteTable(change.table)) {
    const place = placement(before);
    return Object.entries(before).flatMap(([column, value]) => {
      const after = 'after' in change ? change.after[column] : undefined;
      if (!isStringValue(value) || value === after) return [];
      const cells = new Set([value, ...textsIn(value)]);
      if (isStringValue(after)) {
        for (const text of textsIn(after)) cells.delete(text);
      }
      return [...cells].map((content) => ({ content, ...place }));
    });
  }
  const row = noteText(before);
  if (!row) return [];
  if ('after' in change) {
    const after = noteText(change.after);
    if (row.content === after?.content && row.leadIn === after.leadIn) return [];
  }
  const parts = heldTexts(row);
  if (row.leadIn) parts.push(row.content);
  return [row, ...parts.map((content) => ({ ...row, content, leadIn: null }))];
}

interface DeleteContext {
  readonly deletedAt?: string;
  readonly projectNames: readonly string[];
}

function barredChanges(
  run: Run,
  changes: readonly Change[],
  { deletedAt, projectNames }: DeleteContext,
) {
  const saidAt = deletedAt ?? rejectionTime(changes);
  const checks = changes.flatMap((change) =>
    textsToRestore(change).map((row) => ({ change, row, projectNames, saidAt })),
  );
  const forgotten = forgottenAmong(run.db, run.tenantId, checks);
  const digests = checks.map(({ row }) => tombstoneDigest(row));
  const rejected = rejectedValues(run.db, run.tenantId, digests);
  const blocked = new Set<Change>();
  checks.forEach(({ change }, i) => {
    if (forgotten[i] || rejected.has(digests[i]!)) blocked.add(change);
  });
  const ids = new Set<string>();
  const barredRecords: Record<string, number> = {};
  for (const change of blocked) {
    const { table } = change;
    if (isNoteTable(table)) ids.add(String(rowBefore(change).id));
    else barredRecords[table] = (barredRecords[table] ?? 0) + 1;
  }
  keepReplacements(changes, ids, blocked);
  return { blocked, barred: [...ids], barredRecords };
}

/** A live merge is deleted just before its successor is inserted. A faded one changes id in place. */
function keepReplacements(
  changes: readonly Change[],
  ids: ReadonlySet<string>,
  blocked: Set<Change>,
): void {
  const keep = new Set(ids);
  let replacing = false;
  for (const change of changes) {
    if (!isNoteTable(change.table)) continue;
    const id = String(rowBefore(change).id);
    if (change.table === 'memories' && 'gone' in change) {
      replacing = ids.has(id) && change.gone.source === 'consolidation';
    } else if (change.table === 'memories' && 'made' in change) {
      if (replacing && change.made.source === 'consolidation') keep.add(id);
      replacing = false;
    }
    if (!keep.has(id)) continue;
    blocked.add(change);
    if ('after' in change) keep.add(String(change.after.id));
  }
}

// Editing a rejection's reason leaves the digest in place. Its old text needs the same check.
const isRefusal = (change: Change): boolean =>
  change.table === 'forgotten_values' ||
  (change.table === 'rejected_values' && !('after' in change));

// Older undo files have only the time on the rejection itself.
function rejectionTime(changes: readonly Change[]): string | undefined {
  for (const change of changes) {
    if (change.table !== 'rejected_values' || 'gone' in change) continue;
    const at = ('made' in change ? change.made : change.after).rejected_at;
    if (isStringValue(at)) return at;
  }
  return undefined;
}

function undoChanges(
  db: DatabaseSyncLike,
  tenantId: string,
  changes: readonly Change[],
  deletion: DeleteContext,
) {
  const noteTenants = new Map(
    changes
      .filter((change) => change.table === 'memories')
      .map(rowBefore)
      .map((row) => [String(row.id), row.tenant_id!]),
  );
  const run: Run = { db, tables: new Map(), lost: new Set(), tenantId, noteTenants };
  const missed: Record<string, number> = {};
  let restored = 0;
  let records = 0;
  let owners = 0;
  const restore = (change: Change): void => {
    let back = false;
    try {
      back = withWriteScope(db, 'undo_row', () => takeBack(run, change));
    } catch (error) {
      if (!refused(error)) throw error;
    }
    if (back) restored += 1;
    else missed[change.table] = (missed[change.table] ?? 0) + 1;
    if (back && isRecordChange(change)) records += 1;
    if (back && isOwnerChange(change)) owners += 1;
  };
  // Only refusals that survive this undo can keep a text out.
  const reversed = [...changes].reverse();
  for (const change of reversed) if (isRefusal(change)) restore(change);
  const { blocked, barred, barredRecords } = barredChanges(run, changes, deletion);
  for (const change of reversed) {
    if (!isRefusal(change) && !blocked.has(change)) restore(change);
  }
  return { restored, missed, records, owners, barred, barredRecords, lostColumns: [...run.lost] };
}

/** The notes `changes` touched, each with the row it was before the first of them. */
function notesBefore(changes: readonly Change[]): Map<string, Row> {
  const notes = new Map<string, Row>();
  for (const change of changes) {
    if (change.table !== 'memories') continue;
    const row = rowBefore(change);
    notes.set(String(row.id), { ...row, ...notes.get(String(row.id)) });
  }
  return notes;
}

/** An old vector is right for the old text only. A sleep can have made one for the text without the
 * name, and a person can have edited the note since. */
function settleVectors(
  db: DatabaseSyncLike,
  changes: readonly Change[],
  notes: ReadonlyMap<string, Row>,
): void {
  for (const change of changes) {
    if (change.table !== 'memory_vectors' || !('gone' in change)) continue;
    const id = String(change.gone.memory_id);
    const note = notes.get(id);
    if (!note) continue;
    const text = pick(note, ['id', 'content', 'lead_in']);
    if (holds(db, 'memories', text)) {
      set(db, 'memory_vectors', { memory_id: id }, pick(change.gone, ['model', 'dim', 'vector']));
    } else remove(db, 'memory_vectors', { memory_id: id });
  }
}

const stringsOf = (json: string): string[] => {
  const list = tryParseJson(json);
  return Array.isArray(list) ? list.filter(isJsonString) : [];
};

/** Writes the index rows of the notes whose texts moved, or that went or were made. */
function reindex(db: DatabaseSyncLike, tenantId: string, notes: readonly Row[]): void {
  const ids = notes.filter((note) => 'content' in note).map((note) => String(note.id));
  const sql =
    `SELECT id, content, lead_in AS leadIn, tags_json AS tags FROM memories ` +
    `WHERE tenant_id = ? AND id IN (SELECT value FROM json_each(?))`;
  // SAFETY: the SELECT names these four TEXT columns.
  const rows = db.prepare(sql).all(tenantId, JSON.stringify(ids)) as {
    id: string;
    content: string;
    leadIn: string | null;
    tags: string;
  }[];
  replaceFtsRows(
    db,
    rows.map((row) => ({ ...row, tags: stringsOf(row.tags) })),
    ids,
  );
}

/** A sleep since the delete can have read graph names from the texts without the person's name. */
function refreshGraph(db: DatabaseSyncLike, tenantId: string, ids: readonly string[]): void {
  const sql =
    `SELECT DISTINCT memory_id AS id FROM entities WHERE tenant_id = ? AND instr(name, ?) > 0 ` +
    `AND memory_id IN (SELECT value FROM json_each(?))`;
  // SAFETY: the SELECT names this one TEXT column.
  const stale = db.prepare(sql).all(tenantId, MARK, JSON.stringify(ids)) as { id: string }[];
  for (const { id } of stale) markGraphDirty(db, tenantId, memoryIdOrNull(id));
}

/** Those of the notes that `changes` removed that a store holds now, live or faded. */
function returned(db: DatabaseSyncLike, changes: readonly Change[]): number {
  const gone = changes.flatMap((change) =>
    'gone' in change && isNoteTable(change.table) ? [String(change.gone.id)] : [],
  );
  const ids = JSON.stringify([...new Set(gone)]);
  const among = 'WHERE id IN (SELECT value FROM json_each(?))';
  const sql = `SELECT id FROM memories ${among} UNION SELECT id FROM dormant_memories ${among}`;
  return db.prepare(sql).all(ids, ids).length;
}

/** Brings a deleted person back: the rows, and with them the search index, the vectors, the mirrors
 * and the count of forgotten notes. */
export function undoPerson(
  db: DatabaseSyncLike,
  files: StoreFiles,
  deletion: DeleteContext & { tenantId: string; changes: readonly Change[]; actor: string },
): UndoResult {
  const { tenantId, changes, actor } = deletion;
  const notes = notesBefore(changes);
  const ids = [...notes.keys()];
  const result = withWriteScope(db, 'undo_person', () => {
    const here = returned(db, changes);
    const done = undoChanges(db, tenantId, changes, deletion);
    settleVectors(db, changes, notes);
    reindex(db, tenantId, [...notes.values()]);
    markMirrorsDue(db, ids);
    refreshGraph(db, tenantId, ids);
    const result = { ...done, notes: returned(db, changes) - here };
    const { restored, missed, records } = done;
    const counts = Object.values(done.barredRecords);
    const barred = counts.reduce((n, count) => n + count, done.barred.length);
    const metadata = { notes: result.notes, records, restored, missed, barred };
    audit(db, 'undo', { tenantId, actor, metadata });
    return result;
  });
  deferDueMirrors(files);
  const forgotten = -result.notes;
  if (forgotten < 0) updateStatsUnlessBusy(db, files, { forgotten }, 'the notes are back');
  return result;
}
