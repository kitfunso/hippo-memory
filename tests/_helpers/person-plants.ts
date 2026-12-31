// A person's name in every text column of a store, so a test sees each place that a delete must reach.
import type { DatabaseSyncLike } from '../../src/db/index.js';

interface Col {
  name: string;
  type: string;
  notnull: number;
  dflt: unknown;
  pk: number;
}

interface Table {
  readonly table: string;
  readonly cols: Col[];
}

export function schema(db: DatabaseSyncLike): Table[] {
  // SAFETY: each SELECT here names the columns of its row type.
  const tables = db
    .prepare(`SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%'`)
    .all() as Array<{ name: string }>;
  return tables.map(({ name }) => ({
    table: name,
    // SAFETY: the SELECT names every key of Col.
    cols: db
      .prepare(`SELECT name, type, "notnull", dflt_value AS dflt, pk FROM pragma_table_info(?)`)
      .all(name) as Col[],
  }));
}

const isText = (c: Col): boolean => !/INT|REAL|FLOA|DOUB|BLOB/i.test(c.type);

type Cells = Record<string, string | number | null | Uint8Array>;

/** One row with `cells`; every other column that must hold a value gets one no name is in. */
function insertRow(db: DatabaseSyncLike, { table, cols }: Table, cells: Cells, n: number): void {
  const values: Cells = {};
  for (const c of cols) {
    if (c.name in cells) values[c.name] = cells[c.name]!;
    else if (c.name === 'tenant_id') values[c.name] = 'default';
    else if (c.name === 'key_id' && table === 'api_key_scope_grants') values[c.name] = 'key-planted';
    else if ((c.notnull && c.dflt === null) || c.pk) {
      if (c.pk && c.type === 'INTEGER' && cols.filter((x) => x.pk).length === 1) continue;
      values[c.name] = isText(c) ? `v${n}` : c.type === 'BLOB' ? new Uint8Array([0]) : n;
    }
  }
  const names = Object.keys(values);
  db.prepare(
    `INSERT INTO "${table}" (${names.map((k) => `"${k}"`).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
  ).run(...Object.values(values));
}

/** One row of `table` as the schema takes it. */
export function plantRow(db: DatabaseSyncLike, table: string, cells: Cells): void {
  insertRow(
    db,
    schema(db).find((one) => one.table === table)!,
    cells,
    1,
  );
}

/** A store whose rows can be set to anything: no trigger, no check, no foreign key. */
function loosen(db: DatabaseSyncLike): void {
  // SAFETY: the SELECT names `name`.
  const triggers = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`).all() as Array<{ name: string }>;
  for (const t of triggers) db.exec(`DROP TRIGGER "${t.name}"`);
  db.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON;');
}

/** A row for each text column of the newest schema, with `name` in that column; gives where each one is. */
export function plantInEveryColumn(db: DatabaseSyncLike, name: string): { table: string; column: string }[] {
  loosen(db);
  db.prepare(
    `INSERT INTO api_keys (key_id, key_hash, tenant_id, created_at, role) VALUES ('key-planted', 'h', 'default', 't', 'admin')`,
  ).run();
  const planted: { table: string; column: string }[] = [];
  for (const table of schema(db)) {
    for (const { name: column } of table.cols.filter((c) => isText(c) && c.name !== 'tenant_id')) {
      insertRow(db, table, { [column]: `about ${name} here` }, planted.length + 1);
      planted.push({ table: table.table, column });
    }
  }
  return planted;
}
