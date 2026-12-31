// The look over hippo.db for a person: every text column, and the notes a delete takes.
import type {
  PersonFound,
  PersonHit,
  PersonQuery,
  PlaceAction,
} from '../../../base/ports/store/person.js';
import { BadRequestError } from '../../../base/errors/api-errors.js';
import { isGeneratedSummary, type MemoryEntry } from '../../../base/memory/entry.js';
import {
  rejectionDigest,
  rowDigests,
  tombstoneDigest,
} from '../../../base/records/rejection-digest.js';
import { heldTexts, identityText } from '../../../base/util/same-text.js';
import { ownScopeTouches, PERSONAL_SCOPE_PREFIX } from '../../../base/scope/recall-scope.js';
import {
  isJsonObject,
  isJsonString,
  textsIn,
  tryParseJson,
  type JsonObject,
} from '../../../base/util/json.js';
import { loneWords, namePatterns, tester } from '../../../base/records/person-name.js';
import { isFileRewritten } from '../../../db/old-text.js';
import { errorFields, errorMessage, log } from '../../../base/util/log.js';
import { DEFAULT_TENANT_ID } from '../../../base/util/tenant.js';
import type { DatabaseSyncLike } from '../../../db/index.js';
import { dormantSnapshotsByIds, dormantSnapshotsWhere } from '../dormant/dormant-rows.js';
import { MEMORY_BACKED_TABLES, memoriesBackingAmong } from '../entries/delete-and-batch.js';
import { readEntriesByIds } from '../entries/entry-reads.js';
import { derivedRows } from '../entries/merge-sources.js';
import { listLiveOwnedKeyIds } from '../keys/auth.js';
import { handleNow } from '../runtime/handle-clock.js';
import { MEMORY_SELECT_COLUMNS, rowToEntry, type MemoryRow } from '../runtime/rows.js';
import { COPY_STAYS, isFolderTag, isNoteTable, placeOf, typedReason } from './person-places.js';

const jsonKey = (column: string, key: string): string =>
  `CASE WHEN json_valid(${column}) THEN json_extract(${column}, '$.${key}') END`;

const rawTenant = jsonKey('payload_json', 'tenant_id');

// Where a row's tenant is read when its own `tenant_id` does not say; null for a row of no tenant.
const TENANT_OF = new Map([
  // `unknown` is what an old archive row got when nothing said whose it was.
  ['raw_archive', `coalesce(nullif(${rawTenant}, 'unknown'), '${DEFAULT_TENANT_ID}')`],
  [
    'api_key_scope_grants',
    '(SELECT tenant_id FROM api_keys k WHERE k.key_id = api_key_scope_grants.key_id)',
  ],
  // Its writer leaves `tenant_id` at the column default, so its note says whose a conflict is.
  [
    'memory_conflicts',
    'coalesce((SELECT tenant_id FROM memories m WHERE m.id = memory_a_id), ' +
      'memory_conflicts.tenant_id)',
  ],
  // A sleep run is the whole store's.
  ['consolidation_runs', null],
]);

/** The scope of the note that `column` of `table` names, live or faded. */
const noteScope = (table: string, column = 'memory_id'): string =>
  `coalesce((SELECT m.scope FROM memories m WHERE m.id = "${table}"."${column}"), ` +
  `(SELECT ${jsonKey('d.entry_json', 'scope')} FROM dormant_memories d ` +
  `WHERE d.tenant_id = "${table}".tenant_id AND d.id = "${table}"."${column}"))`;

// Two notes stand behind a conflict, and one personal note is enough to keep it back.
const CONFLICT_SCOPE =
  `(SELECT m.scope FROM memories m WHERE m.id IN (memory_a_id, memory_b_id) ` +
  `ORDER BY instr(lower(m.scope), '${PERSONAL_SCOPE_PREFIX}') > 0 DESC LIMIT 1)`;

// Written from its note, so whoever may read the note may read the row.
const MADE_FROM_NOTE = [...MEMORY_BACKED_TABLES, 'entities'];

// Where a row keeps who may read it, when not in `scope`; null for a scope that is no row's own.
const SCOPE_OF = new Map<string, string | null>([
  ['dormant_memories', jsonKey('entry_json', 'scope')],
  ['raw_archive', jsonKey('payload_json', 'scope')],
  ['memory_quarantine', 'original_scope'],
  ['memory_conflicts', CONFLICT_SCOPE],
  ['api_key_scope_grants', null],
  ['private_reads', null],
  ...MADE_FROM_NOTE.map((table) => [table, noteScope(table)] as const),
]);

// The column that names a row's note, so one personal note counts once.
const NOTE_OF = new Map([
  ['memories', 'id'],
  ['dormant_memories', 'id'],
  ['raw_archive', 'memory_id'],
  ['memory_quarantine', 'memory_id'],
  ...MADE_FROM_NOTE.map((table) => [table, 'memory_id'] as const),
]);

// A faded or archived copy holds its whole note as JSON, also the owner and the source.
const COPIES: ReadonlySet<string> = new Set([
  'dormant_memories.entry_json',
  'raw_archive.payload_json',
]);

// Where one word of a name is counted: the notes and the records.
const COUNTED: ReadonlySet<string> = new Set([
  'memories',
  'dormant_memories',
  ...MEMORY_BACKED_TABLES,
]);

export interface Table {
  readonly name: string;
  readonly text: readonly string[];
  /** The columns that refuse NULL. */
  readonly required: ReadonlySet<string>;
  /** The columns of its whole primary key, or `rowid`. */
  readonly key: readonly string[];
  /** SQL for the row's tenant, or null when nothing says whose the row is. */
  readonly tenantSql: string | null;
  readonly scopeSql: string | null;
}

/** One row, as a write finds it again: by its whole key, so nothing decides twice whose it is. */
export interface RowAt {
  readonly table: Table;
  readonly key: readonly string[];
}

export interface PlacedHit extends PersonHit {
  readonly at: RowAt;
}

interface Column {
  readonly name: string;
  readonly type: string;
  readonly pk: number;
  readonly notnull: number;
}

/** `sql` when this database can answer it over `table`: an older copy of the store can lack a table
 * or a column that it names, and is then searched without it. */
function readable(db: DatabaseSyncLike, table: string, sql: string | null): string | null {
  try {
    if (sql !== null) db.prepare(`SELECT ${sql} FROM "${table}"`);
    return sql;
  } catch (err) {
    if (!/no such (table|column)/.test(errorMessage(err))) throw err;
    log.debug(`${table} is searched without its scope or tenant`, errorFields(err));
    return null;
  }
}

/** Every real table of the live schema with its text columns; the search indexes are copies. */
function tablesOf(db: DatabaseSyncLike): Table[] {
  // SAFETY: each SELECT names the columns of its row type.
  const names = db
    .prepare(
      `SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' ` +
        `AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    )
    .all() as Array<{ name: string }>;
  const columns = db.prepare('SELECT name, type, pk, "notnull" FROM pragma_table_info(?)');
  return names.map(({ name }) => {
    // SAFETY: the SELECT above names the columns of Column.
    const cols = columns.all(name) as Column[];
    const has = (column: string): boolean => cols.some((c) => c.name === column);
    const key = cols
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name);
    const pick = (own: ReadonlyMap<string, string | null>, column: string): string | null =>
      own.has(name) ? readable(db, name, own.get(name)!) : has(column) ? column : null;
    return {
      name,
      required: new Set(cols.filter((c) => c.notnull === 1).map((c) => c.name)),
      text: cols
        .filter((c) => c.name !== 'tenant_id' && !/INT|REAL|FLOA|DOUB|BLOB/i.test(c.type))
        .map((c) => c.name),
      key: key.length > 0 ? key : ['rowid'],
      tenantSql: pick(TENANT_OF, 'tenant_id'),
      scopeSql: pick(SCOPE_OF, 'scope'),
    };
  });
}

// `__` tenants are the host's own (sleep's audit rows, unrouted dead letters), not a company.
const hostRow = (tenantSql: string): string => `substr(${tenantSql}, 1, 2) = '__'`;

/** True when no table holds a row of another company, so a table that names none is the caller's. */
function holdsOneTenant(db: DatabaseSyncLike, tables: readonly Table[], tenantId: string): boolean {
  return tables.every(
    ({ name, tenantSql }) =>
      tenantSql === null ||
      db
        .prepare(
          `SELECT 1 FROM "${name}" WHERE ${tenantSql} <> ? AND NOT ${hostRow(tenantSql)} LIMIT 1`,
        )
        .get(tenantId) === undefined,
  );
}

/** The texts of a note's JSON copy that a delete may change. */
function copyTexts({ owner: _owner, source: _source, ...rest }: JsonObject): string[] {
  const texts = Object.entries(rest).filter(([field]) => !COPY_STAYS.has(field));
  return textsIn(JSON.stringify(texts)).filter((text) => !isFolderTag(text));
}

/** The texts of a cell that can be about a person: no folder name in a note's tags or copy is. */
function ownTexts(table: string, column: string, value: string): string[] {
  if (column === 'tags_json') return textsIn(value).filter((text) => !isFolderTag(text));
  const copy = COPIES.has(`${table}.${column}`) ? tryParseJson(value) : undefined;
  return isJsonObject(copy) ? copyTexts(copy) : textsIn(value);
}

/** What happens to a note's JSON copy: it is found by the fields that a delete may change, as the
 * live columns of their names are; a name in another field is only reported. */
function copyAction(look: Look, table: string, json: string): PlaceAction | undefined {
  const copy = tryParseJson(json);
  const named = textsIn(json).some(look.named);
  const archived = table === 'raw_archive';
  if (!isJsonObject(copy)) return named ? (archived ? 'row' : 'json') : undefined;
  if (copyTexts(copy).some(look.named)) return archived ? 'row' : 'json';
  const { owner, source } = copy;
  const byId = [owner, source].some((v) => isJsonString(v) && look.ids.has(v));
  if (byId && !archived) return 'id';
  return named || byId ? 'stays' : undefined;
}

interface Look {
  /** Notes that stay as they are, so no place of them is reported. */
  readonly keep: ReadonlySet<string>;
  readonly named: (text: string) => boolean;
  readonly oneWord: (text: string) => boolean;
  readonly ids: ReadonlySet<string>;
  /** No other company has a row here. */
  readonly alone: boolean;
}

/** A row as `searchTable` selects it: every value is text, or null when it holds no text. */
type Row = Readonly<Record<string, string | null>>;

/** The hit a column of one row makes, or none. */
function hitOf(
  look: Look,
  table: string,
  column: string,
  value: string,
  id: string,
): PersonHit | undefined {
  if (COPIES.has(`${table}.${column}`)) {
    const action = copyAction(look, table, value);
    return action && { table, column, id, action };
  }
  // A typed retirement reason is shown with its note, so it loses the name as a record does.
  if (column === 'metadata_json' && table === 'audit_log' && look.named(typedReason(value))) {
    return { table, column, id, action: 'json' };
  }
  const place = placeOf(table, column) ?? 'stays';
  const forId = place === 'id' || place === 'idRow';
  const byId = forId && look.ids.has(value.split('\n', 1)[0]!);
  if (!byId && !ownTexts(table, column, value).some(look.named)) {
    const inFolder = column === 'tags_json' && textsIn(value).some(look.named);
    return inFolder ? { table, column, id, action: 'stays' } : undefined;
  }
  // An id changes only when the caller gave it: a name in an id column is reported, not changed.
  if (place === 'idRow') return { table, column, id, action: byId ? 'row' : 'stays' };
  return { table, column, id, action: forId && !byId ? 'stays' : place };
}

interface Tally {
  readonly hits: PlacedHit[];
  readonly personal: Set<string>;
  readonly personalOwn: Set<string>;
  oneWord: number;
}

function sortRow(look: Look, table: Table, row: Row, tally: Tally): void {
  const key = table.key.map((_, i) => row[`k${i}`]!);
  const at = { table, key };
  const id = key.filter((_, i) => table.key[i] !== 'tenant_id').join('/');
  const values = table.text.flatMap((column, i) => {
    const value = row[`t${i}`];
    return value ? [{ column, value }] : [];
  });
  // A typed reason is listed under the note it retired, so it stays or goes with that note.
  const retired =
    table.name === 'audit_log' ? values.find((c) => c.column === 'target_id')?.value : undefined;
  const hits = values.flatMap(({ column, value }) => {
    const hit = hitOf(look, table.name, column, value, id);
    if (!hit) return [];
    if (retired === undefined || hit.action !== 'json') return [{ ...hit, at }];
    return look.keep.has(retired) ? [] : [{ ...hit, id: retired, at }];
  });
  const scope = row.row_scope ?? null;
  if (scope !== null && !ownScopeTouches(null, scope)) {
    const from = scope.toLowerCase().lastIndexOf(PERSONAL_SCOPE_PREFIX);
    // Their own scope counts for a note; another row there is counted only when it names them.
    const own = look.ids.has(scope.slice(from + PERSONAL_SCOPE_PREFIX.length));
    if (hits.length > 0 || (own && row.row_note)) {
      (own ? tally.personalOwn : tally.personal).add(row.row_note ?? `${table.name}/${id}`);
    }
    return;
  }
  if (isNoteTable(table.name) && look.keep.has(id)) return;
  tally.hits.push(...hits);
  if (!COUNTED.has(table.name)) return;
  const own = ({ column, value }: { column: string; value: string }): string[] =>
    ownTexts(table.name, column, value);
  if (hits.length > 0 && values.some((cell) => own(cell).some(look.named))) return;
  // Only a place that would change is read: a folder or a status is no text about a person.
  // A given id is reported as itself, so it is not also one word of the name.
  const lone = values.some(
    (cell) =>
      (placeOf(table.name, cell.column) ?? 'stays') !== 'stays' &&
      !look.ids.has(cell.value) &&
      own(cell).some(look.oneWord),
  );
  if (lone) tally.oneWord += 1;
}

const textOnly = (sql: string): string => `CASE WHEN typeof(${sql}) = 'text' THEN ${sql} END`;

/** One pass over one table, a row at a time, limited to the tenant where the table names one. */
function searchTable(
  db: DatabaseSyncLike,
  look: Look,
  table: Table,
  { tenantId, noteIds }: { tenantId: string; noteIds?: readonly string[] },
  tally: Tally,
): void {
  const note = NOTE_OF.get(table.name);
  const picked = [
    `${table.scopeSql === null ? 'NULL' : textOnly(table.scopeSql)} AS row_scope`,
    `${note === undefined ? 'NULL' : `"${note}"`} AS row_note`,
    ...table.key.map((column, i) => `CAST("${column}" AS TEXT) AS k${i}`),
    ...table.text.map((column, i) => `${textOnly(`"${column}"`)} AS t${i}`),
  ];
  const { tenantSql } = table;
  // With one company on the store the host's rows are about its people too.
  const host = look.alone && tenantSql !== null ? ` OR ${hostRow(tenantSql)}` : '';
  const mine = tenantSql === null ? 'true' : `(${tenantSql} = ?${host})`;
  const tenant = tenantSql === null ? [] : [tenantId];
  const only = noteIds ? ' AND "id" IN (SELECT value FROM json_each(?))' : '';
  const rows = db.prepare(`SELECT ${picked.join(', ')} FROM "${table.name}" WHERE ${mine}${only}`);
  // SAFETY: each column of this SELECT is a CASE or CAST that gives text or NULL.
  const read = rows.iterate(
    ...tenant,
    ...(noteIds ? [JSON.stringify(noteIds)] : []),
  ) as Iterable<Row>;
  for (const row of read) sortRow(look, table, row, tally);
}

/** True when no company but `tenantId` has a row in this database. */
export const holdsOneCompany = (db: DatabaseSyncLike, tenantId: string): boolean =>
  holdsOneTenant(db, tablesOf(db), tenantId);

/** One search: the places that name the person, and what the search looked for. */
export interface PersonSearch extends Pick<PersonFound, 'oneWord' | 'personal' | 'personalOwn'> {
  readonly hits: readonly PlacedHit[];
  readonly named: (text: string) => boolean;
  readonly ids: ReadonlySet<string>;
}

/** A narrower search. */
export interface PersonSearchIn {
  /** Only the places of these notes. */
  readonly noteIds?: readonly string[];
  /** Without the tables that no delete changes, such as the audit log. */
  readonly changing?: true;
}

const neverChanges = ({ name, text }: Table): boolean =>
  name !== 'audit_log' && text.every((column) => placeOf(name, column) === 'stays');

/** Every place of `tenantId` that names the person of `query`, and where to write each. */
export function searchPerson(
  db: DatabaseSyncLike,
  tenantId: string,
  query: PersonQuery,
  { noteIds, changing }: PersonSearchIn = {},
): PersonSearch {
  const tables = tablesOf(db);
  const look: Look = {
    keep: new Set(query.keep),
    named: tester(namePatterns(query.names)),
    oneWord: tester(namePatterns(loneWords(query.names))),
    ids: new Set(query.ids.flatMap((id) => [id, id.replace(/^user:/, '')]).filter(Boolean)),
    alone: holdsOneTenant(db, tables, tenantId),
  };
  const tally: Tally = { hits: [], personal: new Set(), personalOwn: new Set(), oneWord: 0 };
  for (const table of tables) {
    if ((noteIds && !isNoteTable(table.name)) || (changing && neverChanges(table))) continue;
    if (table.text.length === 0 || (table.tenantSql === null && !look.alone)) continue;
    searchTable(db, look, table, { tenantId, noteIds }, tally);
  }
  const { hits, oneWord } = tally;
  const [personal, personalOwn] = [tally.personal.size, tally.personalOwn.size];
  return { hits, oneWord, personal, personalOwn, named: look.named, ids: look.ids };
}

/** The keys of the given ids that work now. */
export const liveKeys = (
  db: DatabaseSyncLike,
  tenantId: string,
  ids: ReadonlySet<string>,
): string[] =>
  [...ids].flatMap((id) => listLiveOwnedKeyIds(db, tenantId, id, handleNow(db).getTime()));

/** Every place of `tenantId` that names the person of `query`; changes no row. */
export function findPerson(
  db: DatabaseSyncLike,
  tenantId: string,
  query: PersonQuery,
): PersonFound {
  const { goes, mergedIds, recorded, ...taken } = personRows(db, tenantId, query);
  const search = searchPerson(db, tenantId, query);
  const { hits: placed, oneWord, personal, personalOwn, ids } = search;
  const hits = placed.map(({ at: _at, ...hit }) => hit);
  const holders = new Set([...taken.live.map((row) => row.id), ...taken.dormantIds, ...mergedIds]);
  const rows = [...taken.whole, ...taken.cut, ...taken.above].map((row) => {
    const { id, content, leadIn = null, created, source, tags } = row;
    return { id, content, leadIn, created, source, tags, made: !holders.has(id) };
  });
  const keys = liveKeys(db, tenantId, ids).length;
  const rewriteDue = !isFileRewritten(db);
  return {
    hits,
    oneWord,
    personal,
    personalOwn,
    goes,
    mergedIds,
    recorded,
    rows,
    keys,
    rewriteDue,
  };
}

/** The notes of one delete: what the look lists and the delete takes. */
export interface PersonRows {
  /** Live notes that go whole. */
  readonly live: readonly MemoryEntry[];
  /** Faded notes that go whole. */
  readonly dormantIds: readonly string[];
  /** Merged notes that lose one or more of their source texts. */
  readonly mergedIds: readonly string[];
  /** Every id that goes: the above, what hippo made from them, and the summaries over them. */
  readonly goes: readonly string[];
  /** Ids that stay because a record stands on them. */
  readonly recorded: readonly string[];
  /** The summaries over them that nothing else takes. */
  readonly above: readonly MemoryEntry[];
  /** The rows of `goes` that go whole, and the merged ones that lose a text. */
  readonly whole: readonly MemoryEntry[];
  readonly cut: readonly MemoryEntry[];
}

interface Wanted {
  readonly named: (text: string) => boolean;
  readonly alsoGo: ReadonlySet<string>;
  readonly inReach: (row: MemoryEntry) => boolean;
}

interface Holding {
  readonly live: MemoryEntry[];
  readonly dormant: MemoryEntry[];
  readonly mergedIds: string[];
}

function liveNotes(db: DatabaseSyncLike, tenantId: string): MemoryEntry[] {
  const sql = `SELECT ${MEMORY_SELECT_COLUMNS} FROM memories WHERE tenant_id = ?`;
  // SAFETY: MEMORY_SELECT_COLUMNS are the columns of MemoryRow.
  return (db.prepare(sql).all(tenantId) as MemoryRow[]).map(rowToEntry);
}

/** True when a note goes whole, or for a merged note when one of its source texts must go. */
function holdOf(row: MemoryEntry, { named, alsoGo }: Wanted): 'whole' | 'merged' | undefined {
  const texts = heldTexts(row);
  // A merged note keeps its other texts, so only those decide, also when another store changed its
  // copy; its labels lose the name alone.
  if (texts.length > 0) return texts.some(named) ? 'merged' : undefined;
  if (alsoGo.has(row.id)) return 'whole';
  const tags = row.tags.filter((tag) => !isFolderTag(tag));
  const fields = [row.content, row.leadIn, row.artifactRef, ...tags];
  return fields.some((text) => !!text && named(text)) ? 'whole' : undefined;
}

/** The notes that name the person, live and faded. */
function holdersOf(db: DatabaseSyncLike, tenantId: string, wanted: Wanted): Holding {
  const held: Holding = { live: [], dormant: [], mergedIds: [] };
  const divide = (rows: readonly MemoryEntry[], whole: MemoryEntry[]): void => {
    for (const row of rows.filter(wanted.inReach)) {
      const hold = holdOf(row, wanted);
      if (hold === 'whole') whole.push(row);
      if (hold === 'merged') held.mergedIds.push(row.id);
    }
  };
  divide(liveNotes(db, tenantId), held.live);
  const faded = dormantSnapshotsWhere(db, { tenantId }).map((snapshot) => snapshot.entry);
  divide(faded, held.dormant);
  return held;
}

/** The generated summaries at any level over `rows`: each quotes what is under it. */
function summariesAbove(
  db: DatabaseSyncLike,
  tenantId: string,
  rows: readonly MemoryEntry[],
): MemoryEntry[] {
  const seen = new Set<string>();
  const found: MemoryEntry[] = [];
  let next = rows;
  while (next.length > 0) {
    const ids = next.flatMap((row) => row.dagParentId || []).filter((id) => !seen.has(id));
    for (const id of ids) seen.add(id);
    next = [...readEntriesByIds(db, ids, tenantId).values()];
    found.push(...next.filter(isGeneratedSummary));
  }
  return found;
}

/** The holders still in reach, with what hippo made from them and the summaries over all. */
function takenWith(
  db: DatabaseSyncLike,
  tenantId: string,
  { held, wanted, stays }: { held: Holding; wanted: Wanted; stays: ReadonlySet<string> },
) {
  const live = held.live.filter(wanted.inReach);
  const dormant = held.dormant.filter(wanted.inReach);
  const dormantIds = dormant.map((row) => row.id);
  const mergedIds = held.mergedIds.filter((id) => !stays.has(id));
  const made = derivedRows(db, {
    tenantId,
    ids: [...live.map((row) => row.id), ...dormantIds],
    actor: '',
    stays,
    rejected: { holds: wanted.named, mergedIds },
  });
  const whole = [...live, ...dormant, ...made.old, ...made.facts];
  const cut = made.merges.undos.map((undo) => undo.row);
  const taken = new Set([...whole, ...cut].map((row) => row.id));
  const above = summariesAbove(db, tenantId, [...whole, ...cut]).filter(
    (row) => wanted.inReach(row) && !taken.has(row.id),
  );
  const goes = [...taken, ...above.map((row) => row.id)];
  return { live, dormantIds, mergedIds, goes, above, whole, cut };
}

/** The fingerprint of a text to refuse from now on: of the content when it names the person, of both
 * texts when only the lead-in does, and none for a tag or a reference. */
function refusedText(row: MemoryEntry, named: Wanted['named']) {
  if (named(row.content)) return { digest: rejectionDigest(row.content), text: row.content };
  if (!row.leadIn || !named(row.leadIn)) return undefined;
  return { digest: tombstoneDigest(row), text: identityText(row) };
}

/** Live and faded notes by id. */
function notesOf(db: DatabaseSyncLike, tenantId: string, ids: readonly string[]): MemoryEntry[] {
  const faded = [...dormantSnapshotsByIds(db, tenantId, ids).values()];
  const live = [...readEntriesByIds(db, ids, tenantId).values()];
  return [...live, ...faded.map((snapshot) => snapshot.entry)];
}

const digestsOf = (row: MemoryEntry): string[] => [
  ...rowDigests(row),
  ...heldTexts(row).map(rejectionDigest),
];

/** Each text a delete makes hippo refuse, by fingerprint, with the note it stood in. Ask before the
 * notes under records lose the name. */
export function refusedDigests(
  db: DatabaseSyncLike,
  tenantId: string,
  { whole, cut, recorded }: PersonRows,
  { names, keep = [] }: PersonQuery,
): Map<string, { readonly id: string; readonly text: string }> {
  const named = tester(namePatterns(names));
  const refused = new Map<string, { id: string; text: string }>();
  for (const row of [...whole, ...notesOf(db, tenantId, recorded)]) {
    const found = refusedText(row, named);
    if (found) refused.set(found.digest, { id: row.id, text: found.text });
  }
  for (const row of cut) {
    for (const text of [row.content, ...heldTexts(row)].filter(named)) {
      refused.set(rejectionDigest(text), { id: row.id, text });
    }
  }
  // A kept note is free again, and a sleep must be able to write it.
  for (const digest of notesOf(db, tenantId, keep).flatMap(digestsOf)) refused.delete(digest);
  return refused;
}

/** Refuses when a kept note holds a text that the delete makes hippo refuse from then on. */
function refuseKeptText(
  db: DatabaseSyncLike,
  tenantId: string,
  { keep, gone, named }: { keep: readonly string[]; gone: MemoryEntry[]; named: Wanted['named'] },
): void {
  const refused = new Map<string, string>();
  for (const row of gone) {
    const found = refusedText(row, named);
    if (found) refused.set(found.digest, row.id);
  }
  for (const row of notesOf(db, tenantId, keep)) {
    const hit = digestsOf(row).find((digest) => refused.has(digest));
    if (hit === undefined) continue;
    const other = refused.get(hit)!;
    throw new BadRequestError(
      `${row.id} holds the same text as ${other}. Keep ${other} too, or keep neither.`,
    );
  }
}

/** The one list of what a delete of the person takes; changes no row. */
export function personRows(
  db: DatabaseSyncLike,
  tenantId: string,
  { names, keep = [], alsoGo = [] }: PersonQuery,
): PersonRows {
  const named = tester(namePatterns(names));
  const stays = new Set(keep);
  const inReach = (row: MemoryEntry): boolean =>
    !stays.has(row.id) && ownScopeTouches(null, row.scope ?? null);
  const wanted: Wanted = { named, alsoGo: new Set(alsoGo), inReach };
  const held = holdersOf(db, tenantId, wanted);
  const recorded: string[] = [];
  for (;;) {
    const taken = takenWith(db, tenantId, { held, wanted, stays });
    const backed = memoriesBackingAmong(db, [...taken.goes, ...taken.mergedIds]);
    if (backed.size === 0) {
      refuseKeptText(db, tenantId, { keep, gone: taken.whole, named });
      return { ...taken, recorded };
    }
    // Searched again with them staying, as the delete searches: what only they led to stays too.
    for (const id of backed) {
      stays.add(id);
      recorded.push(id);
    }
  }
}
