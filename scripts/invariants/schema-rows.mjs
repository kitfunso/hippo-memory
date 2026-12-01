import { checkExpressions } from './check-expressions.mjs';
import { hash8, withOrdinals } from './lib.mjs';
import { firstOpen, flatSql, groupEnd, topLevelParts } from './sql-text.mjs';

const row = (table, kind, id, text) => ({
  key: `schema:${table}:${kind}:${id}`,
  source: 'schema',
  where: `hippo.db:${table}`,
  text,
});

export function tableColumns(db, table) {
  return db
    .prepare(
      `SELECT name, type, "notnull", pk, dflt_value, hidden FROM pragma_table_xinfo(?, 'main') WHERE hidden IN (0, 2, 3) ORDER BY cid`,
    )
    .all(table);
}

function columnsOf(db, table) {
  return new Map(tableColumns(db, table).map((column) => [column.name, column]));
}

const bareExpression = (part) => part.replace(/\s+(?:ASC|DESC)$/i, '').replace(/\s+COLLATE\s+\S+$/i, '');

export function indexKeyOf(db, name) {
  const names = db
    .prepare(`SELECT name FROM pragma_index_xinfo(?, 'main') WHERE key = 1 ORDER BY seqno`)
    .all(name)
    .map((part) => part.name);
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name)?.sql;
  if (sql === undefined || sql === null) return { parts: names, where: undefined };
  const open = firstOpen(sql);
  const close = groupEnd(sql, open);
  const list = topLevelParts(sql.slice(open + 1, close));
  const where = /^WHERE\s+([\s\S]+)$/i.exec(flatSql(sql.slice(close + 1)))?.[1];
  return { parts: names.map((part, i) => part ?? bareExpression(list[i])), where };
}

const neverNull = (columns, names) => names.every((name) => columns.get(name)?.notnull === 1);

function oneRowEach(table, names, never, scope = '') {
  const key = `(${names.join(', ')})`;
  const nulls = never ? '' : ' that has no NULL part';
  return `${table} holds at most one row for each key ${key}${nulls}${scope}`;
}

function notNullRows(table, columns) {
  return [...columns.values()]
    .filter((column) => column.notnull === 1)
    .map(({ name }) => row(table, 'notnull', name, `${table}.${name} is never NULL`));
}

function primaryKeyRows(db, table, columns) {
  const names = [...columns.values()]
    .filter((column) => column.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((column) => column.name);
  if (names.length === 0) return [];
  const { wr } = db.prepare("SELECT wr FROM pragma_table_list WHERE schema = 'main' AND name = ?").get(table);
  const indexed = db.prepare("SELECT 1 FROM pragma_index_list(?, 'main') WHERE origin = 'pk'").get(table) !== undefined;
  const never = wr === 1 || !indexed || neverNull(columns, names);
  return [row(table, 'pk', names.join(','), oneRowEach(table, names, never))];
}

function uniqueRows(db, table, columns) {
  const indexes = db
    .prepare(`SELECT name, origin FROM pragma_index_list(?, 'main') WHERE "unique" = 1 ORDER BY name`)
    .all(table);
  return indexes.flatMap(({ name, origin }) => {
    if (origin === 'pk') return [];
    const { parts, where } = indexKeyOf(db, name);
    const never = neverNull(columns, parts);
    if (origin === 'u') return [row(table, 'unique', parts.join(','), oneRowEach(table, parts, never))];
    const scope = where === undefined ? '' : `, among the rows where ${where}`;
    return [row(table, 'unique-index', name, oneRowEach(table, parts, never, scope))];
  });
}

function foreignKeyRows(db, table, columns) {
  const links = db
    .prepare(
      `SELECT id, "table" AS ref, "from", "to", on_delete FROM pragma_foreign_key_list(?, 'main') ORDER BY id, seq`,
    )
    .all(table);
  return [...Map.groupBy(links, (link) => link.id).values()].map((parts) => {
    const from = parts.map((part) => part.from);
    const to = parts.map((part) => part.to ?? 'pk').join(',');
    const { ref, on_delete: onDelete } = parts[0];
    const nullable = from.length === 1 ? `${from[0]} is not NULL` : `none of ${from.join(', ')} is NULL`;
    const when = neverNull(columns, from) ? 'always' : `when ${nullable},`;
    const text = `${table}(${from.join(',')}) ${when} names a row of ${ref}(${to}); on delete: ${onDelete}`;
    return row(table, 'fk', `${from.join(',')}->${ref}(${to})`, text);
  });
}

function checkRows(db, table) {
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  return checkExpressions(sql).map((expr) =>
    row(table, 'check', hash8(expr), `${table} never holds a row for which CHECK (${expr}) is false`),
  );
}

export function rowsOfDb(db) {
  const tables = db
    .prepare(
      "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all();
  return withOrdinals(
    tables.flatMap(({ name }) => {
      const columns = columnsOf(db, name);
      return [
        ...notNullRows(name, columns),
        ...primaryKeyRows(db, name, columns),
        ...uniqueRows(db, name, columns),
        ...foreignKeyRows(db, name, columns),
        ...checkRows(db, name),
      ];
    }),
  );
}
