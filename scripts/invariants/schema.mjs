import { checkExpressions } from './check-expressions.mjs';
import { hash8, printWhenRun, withOrdinals } from './lib.mjs';
import { migratedDb } from './migrated.mjs';

const row = (table, kind, id, text) => ({
  key: `schema:${table}:${kind}:${id}`,
  source: 'schema',
  where: `hippo.db:${table}`,
  text,
});

function notNullRows(db, table) {
  return db
    .prepare('SELECT name FROM pragma_table_xinfo(?) WHERE "notnull" = 1 AND hidden IN (0, 2, 3) ORDER BY cid')
    .all(table)
    .map(({ name }) => row(table, 'notnull', name, `${table}.${name} is never NULL`));
}

function primaryKeyRows(db, table) {
  const cols = db
    .prepare('SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk')
    .all(table)
    .map(({ name }) => name);
  return cols.length === 0 ? [] : [row(table, 'pk', cols.join(','), `${table} has one row per (${cols.join(', ')})`)];
}

function uniqueRows(db, table) {
  const indexes = db
    .prepare('SELECT name, "unique", origin, partial FROM pragma_index_list(?) WHERE "unique" = 1 ORDER BY name')
    .all(table);
  return indexes.flatMap(({ name, origin, partial }) => {
    if (origin === 'pk') return [];
    const cols = db
      .prepare('SELECT name FROM pragma_index_xinfo(?) WHERE key = 1 ORDER BY seqno')
      .all(name)
      .map((c) => c.name ?? '<expression>');
    if (origin === 'u') return [row(table, 'unique', cols.join(','), `${table} has one row per (${cols.join(', ')})`)];
    const scope = partial === 1 ? ' among the rows its index covers' : '';
    return [row(table, 'unique-index', name, `${table} has one row per (${cols.join(', ')})${scope}`)];
  });
}

function foreignKeyRows(db, table) {
  const links = db
    .prepare('SELECT id, "table" AS ref, "from", "to", on_delete FROM pragma_foreign_key_list(?) ORDER BY id, seq')
    .all(table);
  const byId = Map.groupBy(links, (link) => link.id);
  return [...byId.values()].map((parts) => {
    const from = parts.map((p) => p.from).join(',');
    const to = parts.map((p) => p.to ?? 'pk').join(',');
    const { ref, on_delete: onDelete } = parts[0];
    return row(
      table,
      'fk',
      `${from}->${ref}(${to})`,
      `${table}(${from}) always names a row of ${ref}(${to}); on delete: ${onDelete}`,
    );
  });
}

function checkRows(db, table) {
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  return checkExpressions(sql).map((expr) =>
    row(table, 'check', hash8(expr), `${table} always satisfies CHECK (${expr})`),
  );
}

export function list() {
  const db = migratedDb();
  const tables = db
    .prepare(
      "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all();
  return withOrdinals(
    tables.flatMap(({ name }) => [
      ...notNullRows(db, name),
      ...primaryKeyRows(db, name),
      ...uniqueRows(db, name),
      ...foreignKeyRows(db, name),
      ...checkRows(db, name),
    ]),
  );
}

await printWhenRun(import.meta.url, list);
