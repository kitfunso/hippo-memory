// The look over every text column of hippo.db for a person.
import type {
  PersonFound,
  PersonHit,
  PersonQuery,
  PlaceAction,
} from '../../../base/ports/store/person.js';
import { ownScopeTouches, PERSONAL_SCOPE_PREFIX } from '../../../base/scope/recall-scope.js';
import {
  isJsonObject,
  isJsonString,
  tryParseJson,
  type JsonValue,
} from '../../../base/util/json.js';
import { loneWords, namePatterns, tester } from '../../../base/records/person-name.js';
import { DEFAULT_TENANT_ID } from '../../../base/util/tenant.js';
import type { DatabaseSyncLike } from '../../../db/index.js';
import { MEMORY_BACKED_TABLES } from '../entries/delete-and-batch.js';
import { placeOf } from './person-places.js';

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

// Where a row keeps who may read it, when not in `scope`; null for a scope that is no row's own.
const SCOPE_OF = new Map([
  ['dormant_memories', jsonKey('entry_json', 'scope')],
  ['raw_archive', jsonKey('payload_json', 'scope')],
  ['memory_quarantine', 'original_scope'],
  ['api_key_scope_grants', null],
  ['private_reads', null],
]);

// The column that names a row's note, so one personal note counts once.
const NOTE_OF = new Map([
  ['memories', 'id'],
  ['dormant_memories', 'id'],
  ['raw_archive', 'memory_id'],
  ['memory_quarantine', 'memory_id'],
]);

// A faded or archived copy holds its note's owner and source inside its JSON.
const COPY_IDS = new Map<string, PlaceAction>([
  ['dormant_memories.entry_json', 'id'],
  ['raw_archive.payload_json', 'stays'],
]);

// Where one word of a name is counted: the notes and the records.
const COUNTED: ReadonlySet<string> = new Set([
  'memories',
  'dormant_memories',
  ...MEMORY_BACKED_TABLES,
]);

interface Table {
  readonly name: string;
  readonly text: readonly string[];
  readonly key: readonly string[];
  /** SQL for the row's tenant, or null when nothing says whose the row is. */
  readonly tenantSql: string | null;
  readonly scopeSql: string | null;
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
  const columns = db.prepare('SELECT name, type, pk FROM pragma_table_info(?)');
  return names.map(({ name }) => {
    // SAFETY: the SELECT above names these three columns.
    const cols = columns.all(name) as Array<{ name: string; type: string; pk: number }>;
    const has = (column: string): boolean => cols.some((c) => c.name === column);
    const key = cols
      .filter((c) => c.pk > 0 && c.name !== 'tenant_id')
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name);
    const pick = (own: ReadonlyMap<string, string | null>, column: string): string | null =>
      own.has(name) ? own.get(name)! : has(column) ? column : null;
    return {
      name,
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

/** The strings a value holds: its own text, or every string and key when it is a JSON document. */
function textsIn(value: string): string[] {
  const parsed = /^\s*[[{]/.test(value) ? tryParseJson(value) : undefined;
  if (parsed === undefined) return [value];
  const texts: string[] = [];
  const left: JsonValue[] = [parsed];
  while (left.length > 0) {
    const next = left.pop()!;
    if (isJsonString(next)) texts.push(next);
    if (isJsonObject(next)) texts.push(...Object.keys(next));
    if (isJsonObject(next) || Array.isArray(next)) {
      for (const child of Object.values(next)) left.push(child);
    }
  }
  return texts;
}

/** True when a note's JSON copy holds one of `ids` as its owner or source. */
function copyHolds(json: string, ids: ReadonlySet<string>): boolean {
  const copy = tryParseJson(json);
  return isJsonObject(copy) && [copy.owner, copy.source].some((v) => isJsonString(v) && ids.has(v));
}

interface Look {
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
  const place = placeOf(table, column) ?? 'stays';
  const forId = place === 'id' || place === 'idRow';
  const byId = forId && look.ids.has(value.split('\n', 1)[0]!);
  if (!byId && !textsIn(value).some(look.named)) {
    const copied = COPY_IDS.get(`${table}.${column}`);
    return copied && copyHolds(value, look.ids) ? { table, column, id, action: copied } : undefined;
  }
  // An id changes only when the caller gave it: a name in an id column is reported, not changed.
  if (place === 'idRow') return { table, column, id, action: byId ? 'row' : 'stays' };
  return { table, column, id, action: forId && !byId ? 'stays' : place };
}

interface Tally {
  readonly hits: PersonHit[];
  readonly personal: Set<string>;
  oneWord: number;
}

function sortRow(look: Look, table: Table, row: Row, tally: Tally): void {
  const id = table.key.map((_, i) => row[`k${i}`]).join('/');
  const values = table.text.flatMap((column, i) => {
    const value = row[`t${i}`];
    return value ? [{ column, value }] : [];
  });
  const hits = values.flatMap(({ column, value }) => {
    const hit = hitOf(look, table.name, column, value, id);
    return hit ? [hit] : [];
  });
  const scope = row.row_scope ?? null;
  if (scope !== null && !ownScopeTouches(null, scope)) {
    const at = scope.toLowerCase().lastIndexOf(PERSONAL_SCOPE_PREFIX);
    // Their own scope counts for a note; another row there is counted only when it names them.
    const theirs = !!row.row_note && look.ids.has(scope.slice(at + PERSONAL_SCOPE_PREFIX.length));
    if (hits.length > 0 || theirs) tally.personal.add(row.row_note ?? `${table.name}/${id}`);
    return;
  }
  tally.hits.push(...hits);
  if (!COUNTED.has(table.name)) return;
  if (hits.length > 0 && values.some(({ value }) => textsIn(value).some(look.named))) return;
  // Only a place that would change is read: a folder or a status is no text about a person.
  // A given id is reported as itself, so it is not also one word of the name.
  const lone = values.some(
    ({ column, value }) =>
      (placeOf(table.name, column) ?? 'stays') !== 'stays' &&
      !look.ids.has(value) &&
      textsIn(value).some(look.oneWord),
  );
  if (lone) tally.oneWord += 1;
}

const textOnly = (sql: string): string => `CASE WHEN typeof(${sql}) = 'text' THEN ${sql} END`;

/** One pass over one table, a row at a time, limited to the tenant where the table names one. */
function searchTable(
  db: DatabaseSyncLike,
  look: Look,
  table: Table,
  tenantId: string,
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
  const where = tenantSql === null ? '' : ` WHERE ${tenantSql} = ?${host}`;
  const rows = db.prepare(`SELECT ${picked.join(', ')} FROM "${table.name}"${where}`);
  // SAFETY: each column of this SELECT is a CASE or CAST that gives text or NULL.
  const read = rows.iterate(...(table.tenantSql === null ? [] : [tenantId])) as Iterable<Row>;
  for (const row of read) sortRow(look, table, row, tally);
}

/** Every place of `tenantId` that names the person of `query`; changes no row. */
export function findPerson(
  db: DatabaseSyncLike,
  tenantId: string,
  query: PersonQuery,
): PersonFound {
  const tables = tablesOf(db);
  const look: Look = {
    named: tester(namePatterns(query.names)),
    oneWord: tester(loneWords(query.names)),
    ids: new Set(query.ids.flatMap((id) => [id, id.replace(/^user:/, '')]).filter(Boolean)),
    alone: holdsOneTenant(db, tables, tenantId),
  };
  const tally: Tally = { hits: [], personal: new Set(), oneWord: 0 };
  for (const table of tables) {
    if (table.text.length === 0 || (table.tenantSql === null && !look.alone)) continue;
    searchTable(db, look, table, tenantId, tally);
  }
  return { hits: tally.hits, oneWord: tally.oneWord, personal: tally.personal.size };
}
