// Takes the names and the ids of a person out of the rows that stay, column by column.
import { cutNames, MARK } from '../../../base/records/person-name.js';
import { REMOVED_ID } from '../../../base/scope/actor.js';
import {
  isJsonObject,
  isJsonString,
  mapJsonStrings,
  tryParseJson,
} from '../../../base/util/json.js';
import { DLQ_REDACTED_NOTE } from '../../../base/util/secret-detect.js';
import type { DatabaseSyncLike, SqlValue } from '../../../db/index.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { renameEntity } from '../graph/graph-writes.js';
import { handleSqlStamp } from '../runtime/handle-clock.js';
import { quoted } from './change-recorder.js';
import { COPY_STAYS, isFolderTag, typedReason } from './person-places.js';
import type { PlacedHit, RowAt } from './person.js';
import { refused } from './undo.js';

// What a note is found by; a change to one makes its vector wrong.
const FOUND_BY = ['content', 'lead_in', 'tags_json'];

/** Whose names and ids go. */
export interface Cut {
  readonly names: readonly string[];
  readonly ids: ReadonlySet<string>;
}

type Cells = Record<string, SqlValue>;

/** Changes each place of `hits` that may change; gives the rows changed by table, the live notes
 * among them, and those of the notes that a search finds by other words now. */
export function cutHits(db: DatabaseSyncLike, cut: Cut, hits: readonly PlacedHit[]) {
  const rows = new Map<RowAt, PlacedHit[]>();
  for (const hit of hits) {
    if (hit.action !== 'stays') rows.set(hit.at, [...(rows.get(hit.at) ?? []), hit]);
  }
  const changed: Record<string, number> = {};
  const noteIds: string[] = [];
  const newTexts: string[] = [];
  for (const [at, own] of rows) {
    const cells = cutRow(db, cut, at, own);
    if (!cells) continue;
    const { name } = at.table;
    changed[name] = (changed[name] ?? 0) + 1;
    if (name !== 'memories') continue;
    noteIds.push(at.key[0]!);
    if (FOUND_BY.some((column) => cells.includes(column))) newTexts.push(at.key[0]!);
  }
  return { changed, noteIds, newTexts };
}

/** The columns that changed; none when the row went with its note, or holds no name after all. */
function cutRow(
  db: DatabaseSyncLike,
  cut: Cut,
  at: RowAt,
  hits: readonly PlacedHit[],
): readonly string[] | undefined {
  if (hits.some((hit) => hit.action === 'row')) {
    return write(db, at, 'DELETE FROM', '') > 0 ? [] : undefined;
  }
  const sql = `SELECT * FROM ${quoted(at.table.name)} WHERE ${byKey(at)}`;
  const was = cachedStatement(db, sql).get(...at.key);
  if (was === undefined) return undefined;
  const to: Cells = {};
  const ids: string[] = [];
  const { required } = at.table;
  for (const { column, action } of hits) {
    if (was[column] === null) continue;
    const value = String(was[column]);
    if (column === 'entry_json') to[column] = cutCopy(cut, value);
    else if (action === 'id') {
      ids.push(column);
      to[column] = required.has(column) ? REMOVED_ID : null;
    } else if (column === 'tags_json') to[column] = cutTags(cut, value);
    else if (at.table.name === 'audit_log') to[column] = cutReason(cut, value);
    else to[column] = cutText(cut, value, markFor(at, column));
    if (to[column] === value) delete to[column];
  }
  const columns = Object.keys(to);
  if (columns.length === 0) return undefined;
  try {
    writeCells(db, at, was, to);
  } catch (error) {
    // A CHECK can refuse an empty id too, and only the store knows its rule.
    if (ids.length === 0 || !refused(error)) throw error;
    writeCells(db, at, was, { ...to, ...Object.fromEntries(ids.map((n) => [n, REMOVED_ID])) });
  }
  return columns;
}

const cutText = ({ names }: Cut, value: string, mark = MARK): string =>
  mapJsonStrings(value, (text) => cutNames(text, names, mark));

const cutTags = (cut: Cut, json: string): string =>
  mapJsonStrings(json, (tag) => (isFolderTag(tag) ? tag : cutNames(tag, cut.names, MARK)));

// Two references made equal would break the table's unique index, so each carries its row's id.
const markFor = ({ table, key }: RowAt, column: string): string =>
  `${table.name}.${column}` === 'delivery_events.artifact_ref' ? `${MARK} ${key[0]}` : MARK;

/** A log row stays as written but for the reason that a person typed. */
function cutReason({ names }: Cut, json: string): string {
  const metadata = tryParseJson(json);
  const typed = typedReason(json);
  // None when a note that went in this delete took it: an empty one must not come back.
  if (!typed || !isJsonObject(metadata) || !isJsonObject(metadata.retired)) return json;
  const reason = cutNames(typed, names, MARK);
  return JSON.stringify({ ...metadata, retired: { ...metadata.retired, reason } });
}

/** A faded note's copy, each field treated as the live column of its name is. */
function cutCopy(cut: Cut, json: string): string {
  const copy = tryParseJson(json);
  if (!isJsonObject(copy)) return cutText(cut, json);
  const fields = Object.entries(copy).map(([field, value]) => {
    if (COPY_STAYS.has(field)) return [field, value];
    if (field !== 'owner' && field !== 'source') {
      const text = JSON.stringify(value);
      return [field, JSON.parse(field === 'tags' ? cutTags(cut, text) : cutText(cut, text))];
    }
    if (!isJsonString(value) || !cut.ids.has(value)) return [field, value];
    return [field, field === 'owner' ? null : REMOVED_ID];
  });
  return JSON.stringify(Object.fromEntries(fields));
}

function writeCells(db: DatabaseSyncLike, at: RowAt, was: Cells, to: Cells): void {
  const { name } = at.table;
  if (name === 'entities') {
    if (to.name) renameEntity(db, String(was.tenant_id), Number(at.key[0]), String(to.name));
    return;
  }
  if ('raw_payload' in to) {
    // The body is not the one that was signed, so its replay must ask for --force.
    to.signature = null;
    to.error = `${to.error ?? was.error}; ${DLQ_REDACTED_NOTE}`;
  }
  if (name === 'memories') {
    to.updated_at = handleSqlStamp(db);
    // The hash is of the old text; a read counts the row again when it is empty.
    if ('content' in to || 'lead_in' in to) to.duplicate_hash = null;
    if (FOUND_BY.some((column) => column in to)) {
      cachedStatement(db, 'DELETE FROM memory_vectors WHERE memory_id = ?').run(at.key[0]!);
    }
  }
  const columns = Object.keys(to);
  if (columns.length === 0) return;
  const set = columns.map((column) => `${quoted(column)} = ?`).join();
  write(
    db,
    at,
    'UPDATE',
    `SET ${set}`,
    columns.map((column) => to[column]!),
  );
}

const byKey = ({ table }: RowAt): string =>
  table.key.map((column) => `${quoted(column)} = ?`).join(' AND ');

function write(
  db: DatabaseSyncLike,
  at: RowAt,
  verb: 'UPDATE' | 'DELETE FROM',
  set: string,
  values: readonly SqlValue[] = [],
): number {
  const sql = `${verb} ${quoted(at.table.name)} ${set} WHERE ${byKey(at)}`;
  return Number(cachedStatement(db, sql).run(...values, ...at.key).changes);
}
