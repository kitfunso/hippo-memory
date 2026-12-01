import { expect } from 'vitest';
import { checkExpressions } from '../../scripts/invariants/check-expressions.mjs';
import { hash8 } from '../../scripts/invariants/lib.mjs';
import { rowsOfDb } from '../../scripts/invariants/schema-rows.mjs';
import { flatSql } from '../../scripts/invariants/sql-text.mjs';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import {
  insertSql,
  parentColumn,
  Seeder,
  layoutOf,
  whereKey,
  type Column,
  type Row,
  type TableLayout,
} from './schema-fill.js';
import { attempt, dropTriggersOn, rolledBack, type SqlParam } from './schema-stores.js';

export interface SchemaKey {
  readonly table: string;
  readonly kind: string;
  readonly id: string;
}

export function parseSchemaKey(key: string): SchemaKey {
  const [, table = '', kind = '', ...rest] = key.split(':');
  return { table, kind, id: rest.join(':') };
}

const listed = new WeakMap<DatabaseSyncLike, Map<string, string>>();

export function listedText(db: DatabaseSyncLike, key: string): string | undefined {
  if (!listed.has(db)) {
    // SAFETY: rowsOfDb returns the lister rows, each with a key and a text.
    const rows = rowsOfDb(db) as { key: string; text: string }[];
    listed.set(db, new Map(rows.map((row) => [row.key, row.text])));
  }
  return listed.get(db)!.get(key);
}

function insertRow(db: DatabaseSyncLike, layout: TableLayout, row: Row): string | null {
  return attempt(
    db,
    insertSql(layout),
    layout.columns.map((column) => row.get(column.name) ?? null),
  );
}

function updateRow(db: DatabaseSyncLike, layout: TableLayout, row: Row, set: Row): string | null {
  const where = whereKey(layout, row);
  const names = [...set.keys()].map((name) => `"${name}" = ?`).join(', ');
  return attempt(db, `UPDATE "${layout.name}" SET ${names} WHERE ${where.sql}`, [...set.values(), ...where.values]);
}

function countOf(db: DatabaseSyncLike, sql: string, values: readonly SqlParam[] = []): number {
  // SAFETY: every caller selects one count column named n.
  return Number((db.prepare(sql).get(...values) as { n: number }).n);
}

export function checkNotNull(db: DatabaseSyncLike, table: string, column: string): void {
  const layout = layoutOf(db, table);
  const refused = `NOT NULL constraint failed: ${table}.${column}`;
  rolledBack(db, () => {
    const seeder = new Seeder(db);
    const base = seeder.row(table);
    expect(insertRow(db, layout, seeder.values(table, new Map([[column, null]])))).toBe(refused);
    expect(insertRow(db, layout, seeder.values(table))).toBeNull();
    expect(updateRow(db, layout, base, new Map([[column, null]]))).toBe(refused);
    expect(updateRow(db, layout, base, new Map([[column, base.get(column)!]]))).toBeNull();
    expect(countOf(db, `SELECT count(*) AS n FROM "${table}" WHERE "${column}" IS NULL`)).toBe(0);
  });
}

type Tuple = readonly SqlParam[];

interface Pool {
  readonly values: readonly SqlParam[];
  readonly parked: SqlParam;
}

const KEY_BASE = 10_000_000;

function partPool(db: DatabaseSyncLike, layout: TableLayout, column: Column, seeder: Seeder): Pool {
  const link = layout.links.find((candidate) => candidate.from === column.name && candidate.parent !== layout.name);
  const make = (n: number): SqlParam => {
    if (link) return seeder.row(link.parent).get(parentColumn(db, link)) ?? null;
    if (column.type === 'INTEGER') return KEY_BASE + n;
    if (column.type === 'REAL') return KEY_BASE + n + 0.5;
    return `${column.name}-k${n}`;
  };
  const nullable = !column.notnull && layout.rowidAlias !== column.name && !(layout.withoutRowid && column.pk > 0);
  return { values: [make(1), make(2), ...(nullable ? [null] : [])], parked: make(3) };
}

function keyPairs(pools: readonly Pool[]): [Tuple, Tuple][] {
  const tuples = pools.reduce<Tuple[]>((acc, pool) => acc.flatMap((t) => pool.values.map((v) => [...t, v])), [[]]);
  return tuples.flatMap((a): [Tuple, Tuple][] => [
    [a, a],
    ...pools.flatMap((pool, i) =>
      pool.values.filter((v) => v !== a[i]).map((v): [Tuple, Tuple] => [a, a.map((w, j) => (j === i ? v : w))]),
    ),
  ]);
}

const sameKey = (a: Tuple, b: Tuple): boolean => a.every((v, i) => v !== null && v === b[i]);
const withKey = (parts: readonly string[], key: Tuple): Row => new Map(parts.map((part, i) => [part, key[i]!]));

export interface UniqueKey {
  readonly table: string;
  readonly parts: readonly string[];
  readonly where: string;
}

function duplicateGroups(db: DatabaseSyncLike, { table, parts, where }: UniqueKey): number {
  const names = parts.map((part) => `"${part}"`).join(', ');
  const present = parts.map((part) => `"${part}" IS NOT NULL`).join(' AND ');
  return countOf(
    db,
    `SELECT count(*) AS n FROM (SELECT 1 FROM "${table}" WHERE (${where}) AND ${present} GROUP BY ${names} HAVING count(*) > 1)`,
  );
}

export function checkUnique(db: DatabaseSyncLike, key: UniqueKey): number {
  const layout = layoutOf(db, key.table);
  const refused = `UNIQUE constraint failed: ${key.parts.map((part) => `${key.table}.${part}`).join(', ')}`;
  let pairs = 0;
  const columns = key.parts.map((part) => layout.columns.find((column) => column.name === part)!);
  for (const viaUpdate of [false, true]) {
    rolledBack(db, () => {
      const seeder = new Seeder(db);
      const pools = columns.map((column) => partPool(db, layout, column, seeder));
      for (const [a, b] of keyPairs(pools)) {
        db.exec('SAVEPOINT pair');
        const first = insertRow(db, layout, seeder.values(key.table, withKey(key.parts, a)));
        expect(first).toBeNull();
        let second: string | null;
        if (viaUpdate) {
          const parked = seeder.values(
            key.table,
            withKey(
              key.parts,
              pools.map((pool) => pool.parked),
            ),
          );
          expect(insertRow(db, layout, parked)).toBeNull();
          second = updateRow(db, layout, parked, withKey(key.parts, b));
        } else second = insertRow(db, layout, seeder.values(key.table, withKey(key.parts, b)));
        expect({ a, b, second }).toEqual({ a, b, second: sameKey(a, b) ? refused : null });
        expect(duplicateGroups(db, key)).toBe(0);
        db.exec('ROLLBACK TO pair');
        db.exec('RELEASE pair');
        pairs += 1;
      }
    });
  }
  return pairs;
}

export function uniqueKeyOf(db: DatabaseSyncLike, { table, kind, id }: SchemaKey): UniqueKey {
  if (kind !== 'unique-index') return { table, parts: id.split(','), where: '1' };
  // SAFETY: the SELECT names one TEXT column, name.
  const parts = db.prepare('SELECT name FROM pragma_index_xinfo(?) WHERE key = 1 ORDER BY seqno').all(id) as {
    name: string;
  }[];
  // SAFETY: the SELECT names one TEXT column, sql.
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(id) as {
    sql: string;
  };
  const partial = /\)\s+WHERE\s+([\s\S]+)$/i.exec(flatSql(sql));
  return { table, parts: parts.map((part) => part.name), where: partial?.[1] ?? '1' };
}

const GENERIC: readonly SqlParam[] = [null, 0, 1, -1, 2, 0.5, -0.5, 1.5, 100, 100.5, 101, '', 'zz'];
const QUOTED = /'((?:[^']|'')*)'/g;

export function poolFor(expr: string): SqlParam[] {
  const strings = [...expr.matchAll(QUOTED)].map((match) => match[1]!.replaceAll("''", "'"));
  const bare = expr.replace(QUOTED, '');
  const numbers = [...bare.matchAll(/(?<![\w.])\d+(?:\.\d+)?/g)].map((match) => Number(match[0]));
  const all = [
    ...GENERIC,
    ...strings,
    ...strings.map((text) => text.toUpperCase()),
    ...strings.map((text) => `${text} `),
    ...numbers.flatMap((x) => [x, x - 1, x + 1, x - 0.5, x + 0.5]),
  ];
  const seen = new Set<string>();
  return all.filter((value) => {
    const id = JSON.stringify(value);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

interface Check {
  readonly expr: string;
  readonly label: string;
}

const CHECK_HEAD = /(?:\bCONSTRAINT\s+("(?:[^"]|"")*"|\w+)\s+)?\bCHECK\s*\(/gi;

function checksOf(db: DatabaseSyncLike, table: string): Check[] {
  // SAFETY: the SELECT names one TEXT column, sql.
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as {
    sql: string;
  };
  // SAFETY: checkExpressions returns the text of each CHECK, in the order the table states them.
  const exprs = checkExpressions(sql) as string[];
  const names = [...sql.matchAll(CHECK_HEAD)].map((match) => match[1]?.replace(/^"|"$/g, '').replaceAll('""', '"'));
  if (names.length !== exprs.length) {
    throw new Error(`${table}: ${names.length} CHECK heads for ${exprs.length} CHECKs`);
  }
  return exprs.map((expr, i) => ({ expr, label: names[i] ?? flatSql(expr) }));
}

function checkOf(db: DatabaseSyncLike, table: string, hash: string): Check {
  const found = checksOf(db, table).find((check) => hash8(check.expr) === hash);
  if (found === undefined) throw new Error(`${table} has no CHECK whose text hashes to ${hash}`);
  return found;
}

function product(pools: readonly (readonly SqlParam[])[]): Tuple[] {
  return pools.reduce<Tuple[]>((acc, pool) => acc.flatMap((t) => pool.map((v) => [...t, v])), [[]]);
}

const CHECK_FAILED = 'CHECK constraint failed: ';

const plain = (error: string | null): string | null =>
  error?.startsWith(CHECK_FAILED) === true ? CHECK_FAILED + flatSql(error.slice(CHECK_FAILED.length)) : error;

function refusalOf(
  db: DatabaseSyncLike,
  oracle: string,
  layout: TableLayout,
  row: Row,
  checks: readonly Check[],
): string | null {
  const unset = layout.columns.find((column) => column.notnull && (row.get(column.name) ?? null) === null);
  if (unset !== undefined) return `NOT NULL constraint failed: ${layout.name}.${unset.name}`;
  db.exec(`DELETE FROM temp."${oracle}"`);
  db.prepare(`INSERT INTO temp."${oracle}" VALUES (${layout.columns.map(() => '?').join(', ')})`).run(
    ...layout.columns.map((column) => row.get(column.name) ?? null),
  );
  const broken = checks.find(
    // SAFETY: the SELECT names one column, v.
    (check) => (db.prepare(`SELECT (${check.expr}) AS v FROM temp."${oracle}"`).get() as { v: SqlParam }).v === 0,
  );
  return broken === undefined ? null : CHECK_FAILED + broken.label;
}

function inSavepoint(db: DatabaseSyncLike, run: () => void): void {
  db.exec('SAVEPOINT candidate');
  try {
    run();
  } finally {
    db.exec('ROLLBACK TO candidate');
    db.exec('RELEASE candidate');
  }
}

export function checkCheck(db: DatabaseSyncLike, table: string, hash: string): number {
  const { expr, label } = checkOf(db, table, hash);
  const checks = checksOf(db, table);
  const layout = layoutOf(db, table);
  const named = new Set(expr.replace(QUOTED, '').match(/[A-Za-z_]\w*/g) ?? []);
  const columns = layout.columns.filter((column) => named.has(column.name)).map((column) => column.name);
  const own = CHECK_FAILED + label;
  const oracle = `oracle_${table}`;
  let refusedByOwn = 0;
  rolledBack(db, () => {
    dropTriggersOn(db, table);
    db.exec(`CREATE TEMP TABLE "${oracle}" AS SELECT * FROM "${table}" WHERE 0`);
    const seeder = new Seeder(db);
    const base = seeder.row(table);
    for (const values of product(columns.map(() => poolFor(expr)))) {
      const set = withKey(columns, values);
      const fresh = seeder.values(table, set);
      const moved = new Map([...base, ...set]);
      const writes: [Row, () => string | null][] = [
        [fresh, () => insertRow(db, layout, fresh)],
        [moved, () => updateRow(db, layout, base, set)],
      ];
      for (const [row, write] of writes) {
        inSavepoint(db, () => {
          const expected = refusalOf(db, oracle, layout, row, checks);
          if (expected === own) refusedByOwn += 1;
          expect({ values, error: plain(write()) }).toEqual({ values, error: expected });
          expect(countOf(db, `SELECT count(*) AS n FROM "${table}" WHERE NOT (${expr})`)).toBe(0);
        });
      }
    }
  });
  expect(refusedByOwn).toBeGreaterThan(0);
  return refusedByOwn;
}
