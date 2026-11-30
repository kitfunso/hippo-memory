import { checkExpressions } from './check-expressions.mjs';
import { hash8, withOrdinals } from './lib.mjs';

const row = (table, kind, id, text) => ({
  key: `schema:${table}:${kind}:${id}`,
  source: 'schema',
  where: `hippo.db:${table}`,
  text,
});

function columnsOf(db, table) {
  const columns = db
    .prepare('SELECT name, type, "notnull", pk FROM pragma_table_xinfo(?) WHERE hidden IN (0, 2, 3) ORDER BY cid')
    .all(table);
  return new Map(columns.map((column) => [column.name, column]));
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
  const { wr } = db.prepare('SELECT wr FROM pragma_table_list WHERE name = ?').get(table);
  const indexed = db.prepare("SELECT 1 FROM pragma_index_list(?) WHERE origin = 'pk'").get(table) !== undefined;
  const never = wr === 1 || !indexed || neverNull(columns, names);
  return [row(table, 'pk', names.join(','), oneRowEach(table, names, never))];
}

function uniqueRows(db, table, columns) {
  const indexes = db
    .prepare('SELECT name, origin, partial FROM pragma_index_list(?) WHERE "unique" = 1 ORDER BY name')
    .all(table);
  return indexes.flatMap(({ name, origin, partial }) => {
    if (origin === 'pk') return [];
    const names = db
      .prepare('SELECT name FROM pragma_index_xinfo(?) WHERE key = 1 ORDER BY seqno')
      .all(name)
      .map((part) => part.name ?? '<expression>');
    const never = neverNull(columns, names);
    if (origin === 'u') return [row(table, 'unique', names.join(','), oneRowEach(table, names, never))];
    const scope = partial === 1 ? ', among the rows its index covers' : '';
    return [row(table, 'unique-index', name, oneRowEach(table, names, never, scope))];
  });
}

function foreignKeyRows(db, table, columns) {
  const links = db
    .prepare('SELECT id, "table" AS ref, "from", "to", on_delete FROM pragma_foreign_key_list(?) ORDER BY id, seq')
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
