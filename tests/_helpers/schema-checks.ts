import { expect } from 'vitest';
import { namedChecks } from '../../scripts/invariants/check-expressions.mjs';
import { hash8 } from '../../scripts/invariants/lib.mjs';
import { indexKeyOf, rowsOfDb } from '../../scripts/invariants/schema-rows.mjs';
import { flatSql } from '../../scripts/invariants/sql-text.mjs';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import {
  columnsNamed,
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

interface SchemaKey {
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
  return attempt(db, `UPDATE main."${layout.name}" SET ${names} WHERE ${where.sql}`, [
    ...set.values(),
    ...where.values,
  ]);
}

function countOf(db: DatabaseSyncLike, sql: string, values: readonly SqlParam[] = []): number {
  // SAFETY: every caller selects one count column named n.
  return Number((db.prepare(sql).get(...values) as { n: number }).n);
}

export function checkNotNull(db: DatabaseSyncLike, table: string, column: string): void {
  const layout = layoutOf(db, table);
  if (layout.generated.has(column)) throw new Error(`${table}.${column} is generated, so no write sets it to NULL`);
  const refused = `NOT NULL constraint failed: ${table}.${column}`;
  rolledBack(db, () => {
    const seeder = new Seeder(db);
    const base = seeder.row(table);
    expect(insertRow(db, layout, seeder.values(table, new Map([[column, null]])))).toBe(refused);
    expect(insertRow(db, layout, seeder.values(table))).toBeNull();
    expect(updateRow(db, layout, base, new Map([[column, null]]))).toBe(refused);
    expect(updateRow(db, layout, base, new Map([[column, base.get(column)!]]))).toBeNull();
    expect(countOf(db, `SELECT count(*) AS n FROM main."${table}" WHERE "${column}" IS NULL`)).toBe(0);
  });
}

type Tuple = readonly SqlParam[];

interface Pool {
  readonly values: readonly SqlParam[];
  readonly make: (n: number) => SqlParam;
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
  return { values: [make(1), make(2), ...(nullable ? [null] : [])], make };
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

const withKey = (parts: readonly string[], key: Tuple): Row => new Map(parts.map((part, i) => [part, key[i]!]));

interface UniqueKey {
  readonly table: string;
  readonly parts: readonly string[];
  readonly where: string;
  readonly index?: string;
}

interface UniqueTally {
  readonly pairs: number;
  readonly refused: number;
  readonly outside: number;
}

interface Placed {
  readonly inside: boolean;
  readonly key: Tuple;
}

const isColumn = (layout: TableLayout, part: string): boolean => layout.columns.some((column) => column.name === part);
const partSql = (layout: TableLayout, part: string): string => (isColumn(layout, part) ? `"${part}"` : `(${part})`);

type Same = (a: SqlParam, b: SqlParam, part: number) => boolean;

interface PairRun {
  readonly db: DatabaseSyncLike;
  readonly layout: TableLayout;
  readonly key: UniqueKey;
  readonly inputs: readonly string[];
  readonly seeder: Seeder;
  readonly pools: readonly Pool[];
  readonly collations: readonly string[];
  readonly same: Same;
}

const quotedName = (name: string): string => `"${name.replaceAll('"', '""')}"`;

function partNames(db: DatabaseSyncLike, index: string): string[] {
  // SAFETY: the SELECT names one column, name.
  const parts = db
    .prepare(`SELECT name FROM pragma_index_xinfo(?, 'main') WHERE key = 1 ORDER BY seqno`)
    .all(index) as { name: string | null }[];
  return parts.map((part) => part.name ?? '<expression>');
}

function keyIndex(db: DatabaseSyncLike, layout: TableLayout, key: UniqueKey): string | undefined {
  if (key.index !== undefined) return key.index;
  // SAFETY: the SELECT names one TEXT column, name.
  const indexes = db
    .prepare(`SELECT name FROM pragma_index_list(?, 'main') WHERE origin IN ('pk', 'u')`)
    .all(key.table) as { name: string }[];
  const found = indexes.find(({ name }) => partNames(db, name).join(',') === key.parts.join(','));
  const rowid = key.parts.length === 1 && key.parts[0] === layout.rowidAlias;
  if (found === undefined && !rowid) throw new Error(`${key.table}: no index holds the key (${key.parts.join(', ')})`);
  return found?.name;
}

function collationsOf(db: DatabaseSyncLike, layout: TableLayout, key: UniqueKey): string[] {
  const index = keyIndex(db, layout, key);
  if (index === undefined) return key.parts.map(() => 'BINARY');
  // SAFETY: the SELECT names one TEXT column, coll.
  const parts = db
    .prepare(`SELECT coll FROM pragma_index_xinfo(?, 'main') WHERE key = 1 ORDER BY seqno`)
    .all(index) as { coll: string }[];
  return parts.map((part) => part.coll);
}

function samenessOf(db: DatabaseSyncLike, collations: readonly string[]): Same {
  const tests = collations.map((coll) => db.prepare(`SELECT (? IS ? COLLATE ${quotedName(coll)}) AS same`));
  // SAFETY: each SELECT names one INTEGER column, same.
  return (a, b, part) => (tests[part]!.get(a, b) as { same: number }).same === 1;
}

function placeOf({ db, layout, key, inputs }: PairRun, row: Tuple): Placed {
  const given = inputs.map((name) => `? AS "${name}"`).join(', ');
  const parts = key.parts.map((part, i) => `${partSql(layout, part)} AS k${i}`).join(', ');
  const sql = `SELECT CASE WHEN (${key.where}) THEN 1 ELSE 0 END AS inside, ${parts} FROM (SELECT ${given})`;
  // SAFETY: the SELECT names inside and one column k<i> for each key part.
  const found = db.prepare(sql).get(...row) as Record<string, SqlParam>;
  return { inside: found.inside === 1, key: key.parts.map((_, i) => found[`k${i}`] ?? null) };
}

const sameValues = ({ same }: PairRun, a: Placed, b: Placed): boolean =>
  a.key.every((v, i) => same(v, b.key[i] ?? null, i));
const refusedPair = (run: PairRun, a: Placed, b: Placed): boolean =>
  a.inside && b.inside && a.key.every((v) => v !== null) && sameValues(run, a, b);

function duplicateGroups({ db, layout, key, collations }: PairRun): number {
  const { table, parts, where } = key;
  const names = parts.map((part, i) => `${partSql(layout, part)} COLLATE ${quotedName(collations[i]!)}`).join(', ');
  const present = parts.map((part) => `${partSql(layout, part)} IS NOT NULL`).join(' AND ');
  return countOf(
    db,
    `SELECT count(*) AS n FROM (SELECT 1 FROM main."${table}" WHERE (${where}) AND ${present} GROUP BY ${names} HAVING count(*) > 1)`,
  );
}

function refusalText(layout: TableLayout, key: UniqueKey): string {
  if (!key.parts.every((part) => isColumn(layout, part))) return `UNIQUE constraint failed: index '${key.index}'`;
  return `UNIQUE constraint failed: ${key.parts.map((part) => `${key.table}.${part}`).join(', ')}`;
}

function inputsOf(layout: TableLayout, key: UniqueKey): string[] {
  const names = layout.columns.map((column) => column.name);
  return columnsNamed(names, ...key.parts, key.where);
}

function expectLiveWhere(db: DatabaseSyncLike, key: UniqueKey): void {
  if (key.index === undefined) return;
  // SAFETY: indexKeyOf returns the WHERE text of a partial index, or undefined.
  const live = (indexKeyOf(db, key.index) as { where?: string }).where ?? '1';
  expect({ index: key.index, where: flatSql(live) }).toEqual({ index: key.index, where: flatSql(key.where) });
}

const PARKED_TRIES = 1000;

function* parkingSpots(pools: readonly Pool[]): Generator<Tuple> {
  for (let n = 3; n < PARKED_TRIES; n += 1) yield pools.map((pool) => pool.make(n));
  yield* product(pools.map((pool) => pool.values));
}

function parkedFor(run: PairRun, first: Placed): Tuple {
  for (const tuple of parkingSpots(run.pools)) {
    if (!refusedPair(run, first, placeOf(run, tuple))) return tuple;
  }
  throw new Error(`${run.key.table}: no parked key is free of the key the first row holds`);
}

function secondWrite(run: PairRun, first: Placed, b: Tuple, viaUpdate: boolean): string | null {
  const { db, layout, key, inputs, seeder } = run;
  if (!viaUpdate) return insertRow(db, layout, seeder.values(key.table, withKey(inputs, b)));
  const parked = seeder.values(key.table, withKey(inputs, parkedFor(run, first)));
  expect(insertRow(db, layout, parked)).toBeNull();
  return updateRow(db, layout, parked, withKey(inputs, b));
}

function pairsOf(run: PairRun, viaUpdate: boolean, tally: UniqueTally): UniqueTally {
  const { db, layout, key, inputs, seeder } = run;
  const refused = refusalText(layout, key);
  let { pairs, refused: refusals, outside } = tally;
  for (const [a, b] of keyPairs(run.pools)) {
    const [first, second] = [placeOf(run, a), placeOf(run, b)];
    const shared = refusedPair(run, first, second);
    db.exec('SAVEPOINT pair');
    expect(insertRow(db, layout, seeder.values(key.table, withKey(inputs, a)))).toBeNull();
    const written = secondWrite(run, first, b, viaUpdate);
    expect({ a, b, second: written }).toEqual({ a, b, second: shared ? refused : null });
    expect(duplicateGroups(run)).toBe(0);
    db.exec('ROLLBACK TO pair');
    db.exec('RELEASE pair');
    pairs += 1;
    if (shared) refusals += 1;
    else if (sameValues(run, first, second) && !(first.inside && second.inside)) outside += 1;
  }
  return { pairs, refused: refusals, outside };
}

export function checkUnique(db: DatabaseSyncLike, key: UniqueKey): UniqueTally {
  const layout = layoutOf(db, key.table);
  expectLiveWhere(db, key);
  const inputs = inputsOf(layout, key);
  const columns = inputs.map((name) => layout.columns.find((column) => column.name === name)!);
  const collations = collationsOf(db, layout, key);
  const same = samenessOf(db, collations);
  let tally: UniqueTally = { pairs: 0, refused: 0, outside: 0 };
  for (const viaUpdate of [false, true]) {
    rolledBack(db, () => {
      const seeder = new Seeder(db);
      const pools = columns.map((column) => partPool(db, layout, column, seeder));
      tally = pairsOf({ db, layout, key, inputs, seeder, pools, collations, same }, viaUpdate, tally);
    });
  }
  expect(tally.refused).toBeGreaterThan(0);
  if (key.where !== '1') expect(tally.outside).toBeGreaterThan(0);
  return tally;
}

export function uniqueKeyOf(db: DatabaseSyncLike, { table, kind, id }: SchemaKey): UniqueKey {
  if (kind !== 'unique-index') return { table, parts: id.split(','), where: '1' };
  // SAFETY: indexKeyOf returns each key part and the WHERE text of a partial index.
  const { parts, where } = indexKeyOf(db, id) as { parts: string[]; where?: string };
  return { table, parts, where: where ?? '1', index: id };
}

const GENERIC: readonly SqlParam[] = [null, 0, 1, -1, 2, 0.5, -0.5, 1.5, 100, 100.5, 101, '', 'zz'];
const QUOTED = /'((?:[^']|'')*)'/g;

function poolFor(expr: string): SqlParam[] {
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

function checksOf(db: DatabaseSyncLike, table: string): Check[] {
  // SAFETY: the SELECT names one TEXT column, sql.
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as {
    sql: string;
  };
  // SAFETY: namedChecks returns each CHECK's text and constraint name, in the order the table states them.
  const checks = namedChecks(sql) as { expr: string; name?: string }[];
  return checks.map(({ expr, name }) => ({ expr, label: name ?? expr }));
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
  const names = layout.columns.map((column) => quotedName(column.name)).join(', ');
  db.prepare(`INSERT INTO temp."${oracle}" (${names}) VALUES (${layout.columns.map(() => '?').join(', ')})`).run(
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
  const columns = columnsNamed(
    layout.columns.map((column) => column.name),
    expr,
  );
  const own = CHECK_FAILED + label;
  const oracle = `oracle_${table}`;
  let refusedByOwn = 0;
  // Before BEGIN: a schema change in the transaction makes SQLite re-read the whole schema at each ROLLBACK TO.
  db.exec(`CREATE TEMP TABLE "${oracle}" AS SELECT * FROM main."${table}" WHERE 0`);
  try {
    rolledBack(db, () => {
      dropTriggersOn(db, table);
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
            expect(countOf(db, `SELECT count(*) AS n FROM main."${table}" WHERE NOT (${expr})`)).toBe(0);
          });
        }
      }
    });
  } finally {
    db.exec(`DROP TABLE temp."${oracle}"`);
  }
  expect(refusedByOwn).toBeGreaterThan(0);
  return refusedByOwn;
}
