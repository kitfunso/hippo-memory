import { expect } from 'vitest';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import { insertSql, parentColumn, Seeder, layoutOf, whereKey, type Link, type TableLayout } from './schema-fill.js';
import { attempt, type SqlParam } from './schema-stores.js';

export const FK_REFUSED = 'FOREIGN KEY constraint failed';

const TARGETS = ['p1', 'p2', 'missing', 'null'] as const;
type Target = (typeof TARGETS)[number];
type Step =
  | { readonly op: 'insert' | 'repoint'; readonly target: Target }
  | { readonly op: 'delete-parent' | 'rekey-parent' };

const STEPS: readonly Step[] = [
  ...TARGETS.map((target): Step => ({ op: 'insert', target })),
  ...TARGETS.map((target): Step => ({ op: 'repoint', target })),
  { op: 'delete-parent' },
  { op: 'rekey-parent' },
];

export const FK_SEQUENCES: readonly (readonly Step[])[] = [
  ...STEPS.map((step) => [step]),
  ...STEPS.flatMap((first) => STEPS.map((second) => [first, second])),
];

const REFUSING = new Set(['NO ACTION', 'RESTRICT']);

const NEEDS_SOURCE = 'graph row needs a memory or a source object';
const NULL_REFUSED = new Map([
  ['entities.memory_id', NEEDS_SOURCE],
  ['relations.memory_id', NEEDS_SOURCE],
]);

export function foreignKeyOf(db: DatabaseSyncLike, table: string, id: string): Link {
  const [from = '', rest = ''] = id.split('->');
  const parent = rest.slice(0, rest.indexOf('('));
  const link = layoutOf(db, table).links.find((candidate) => candidate.from === from && candidate.parent === parent);
  if (link === undefined) throw new Error(`${table} has no foreign key ${id}`);
  return link;
}

interface World {
  readonly db: DatabaseSyncLike;
  readonly child: TableLayout;
  readonly parent: TableLayout;
  readonly link: Link;
  readonly to: string;
  readonly seeder: Seeder;
  readonly p1: Map<string, SqlParam>;
  readonly p2Key: SqlParam;
  readonly c0: Map<string, SqlParam>;
  minted: number;
  readonly soleKey: boolean;
}

function count(db: DatabaseSyncLike, sql: string, values: readonly SqlParam[]): number {
  // SAFETY: every caller selects one count column named n.
  return Number((db.prepare(sql).get(...values) as { n: number }).n);
}

const fresh = (world: World, word: string): SqlParam => {
  world.minted += 1;
  const column = world.parent.columns.find((candidate) => candidate.name === world.to)!;
  return column.type === 'INTEGER' ? 987_000_000 + world.minted : `${word}-${world.minted}`;
};

function parentHas(world: World, key: SqlParam): boolean {
  return count(world.db, `SELECT count(*) AS n FROM main."${world.parent.name}" WHERE "${world.to}" IS ?`, [key]) > 0;
}

function refsTo(world: World, key: SqlParam): number {
  return count(world.db, `SELECT count(*) AS n FROM main."${world.child.name}" WHERE "${world.link.from}" IS ?`, [key]);
}

function childCount(world: World, where: string, keys: readonly SqlParam[]): number {
  const self = world.child.name === world.parent.name;
  const beside = self ? ` AND "${world.to}" IS NOT ? AND "${world.to}" IS NOT ?` : '';
  const sql = `SELECT count(*) AS n FROM main."${world.child.name}" WHERE (${where})${beside}`;
  return count(world.db, sql, self ? keys : []);
}

function valueFor(world: World, target: Target): SqlParam {
  if (target === 'p1') return world.p1.get(world.to) ?? null;
  if (target === 'p2') return world.p2Key;
  if (target === 'missing') return fresh(world, 'missing');
  return null;
}

function soleKeyOf(db: DatabaseSyncLike, table: string, column: string): boolean {
  // SAFETY: the SELECT names one count column, n.
  const found = db
    .prepare(
      `SELECT count(*) AS n FROM pragma_index_list(?, 'main') l
       WHERE l."unique" = 1 AND l.partial = 0
         AND (SELECT count(*) FROM pragma_index_info(l.name, 'main')) = 1
         AND (SELECT name FROM pragma_index_info(l.name, 'main')) = ?`,
    )
    .get(table, column) as { n: number };
  return found.n > 0;
}

function childExists(world: World): boolean {
  const where = whereKey(world.child, world.c0);
  return count(world.db, `SELECT count(*) AS n FROM main."${world.child.name}" WHERE ${where.sql}`, where.values) > 0;
}

function writeChild(world: World, op: 'insert' | 'repoint', value: SqlParam): string | null {
  const given = new Map([[world.link.from, value]]);
  if (op === 'insert') {
    const row = world.seeder.values(world.child.name, given);
    const error = attempt(
      world.db,
      insertSql(world.child),
      world.child.columns.map((column) => row.get(column.name) ?? null),
    );
    return error;
  }
  const where = whereKey(world.child, world.c0);
  const error = attempt(world.db, `UPDATE main."${world.child.name}" SET "${world.link.from}" = ? WHERE ${where.sql}`, [
    value,
    ...where.values,
  ]);
  if (error === null) world.c0.set(world.link.from, value);
  return error;
}

function pointAt(world: World, op: 'insert' | 'repoint', target: Target): void {
  const value = valueFor(world, target);
  const touches = op === 'insert' || childExists(world);
  const orphan = touches && value !== null && !parentHas(world, value);
  const column = world.child.columns.find((candidate) => candidate.name === world.link.from)!;
  const unset = touches && value === null && column.notnull;
  const moving = op === 'insert' || world.c0.get(world.link.from) !== value;
  const taken = touches && moving && value !== null && world.soleKey && refsTo(world, value) > 0;
  const guarded =
    op === 'insert' && value === null ? NULL_REFUSED.get(`${world.child.name}.${column.name}`) : undefined;
  const expected = unset
    ? `NOT NULL constraint failed: ${world.child.name}.${column.name}`
    : guarded !== undefined
      ? guarded
      : taken
        ? `UNIQUE constraint failed: ${world.child.name}.${column.name}`
        : orphan
          ? FK_REFUSED
          : null;
  const old = world.c0.get(world.link.from) ?? null;
  const before = { at: refsTo(world, value), left: refsTo(world, old) };
  const error = writeChild(world, op, value);
  expect({ op, target, error }).toEqual({ op, target, error: expected });
  if (expected !== null || !touches || !moving) return;
  const gained = refsTo(world, value) - before.at;
  const lost = op === 'repoint' ? before.left - refsTo(world, old) : 0;
  expect({ op, target, gained, lost }).toEqual({ op, target, gained: 1, lost: op === 'repoint' ? 1 : 0 });
}

function parentWrite(world: World, op: 'delete-parent' | 'rekey-parent', next: SqlParam): string | null {
  const where = whereKey(world.parent, world.p1);
  if (op === 'delete-parent') {
    return attempt(world.db, `DELETE FROM main."${world.parent.name}" WHERE ${where.sql}`, where.values);
  }
  return attempt(world.db, `UPDATE main."${world.parent.name}" SET "${world.to}" = ? WHERE ${where.sql}`, [
    next,
    ...where.values,
  ]);
}

function changeParent(world: World, op: 'delete-parent' | 'rekey-parent'): void {
  const key = world.p1.get(world.to) ?? null;
  const next = fresh(world, 'rekeyed');
  const there = parentHas(world, key);
  const refs = refsTo(world, key);
  const action = op === 'delete-parent' ? world.link.onDelete : world.link.onUpdate;
  const nullAt = `"${world.link.from}" IS NULL`;
  const before = { total: childCount(world, '1', [key, next]), nulls: childCount(world, nullAt, [key, next]) };
  const error = parentWrite(world, op, next);
  const refused = there && refs > 0 && REFUSING.has(action);
  expect({ op, action, refs, refused: error === FK_REFUSED }).toEqual({ op, action, refs, refused });
  if (refused || !there) return;
  if (op === 'rekey-parent') world.p1.set(world.to, next);
  const pointed = world.c0.get(world.link.from) === key;
  if (pointed && action === 'CASCADE' && op === 'rekey-parent') world.c0.set(world.link.from, next);
  if (pointed && action === 'SET NULL') world.c0.set(world.link.from, null);
  expect({ op, action, left: refsTo(world, key) }).toEqual({ op, action, left: 0 });
  if (action === 'CASCADE') {
    const moved = op === 'delete-parent' ? before.total - childCount(world, '1', [key, next]) : refsTo(world, next);
    expect({ op, action, moved }).toEqual({ op, action, moved: refs });
  }
  if (action === 'SET NULL') {
    const nulled = childCount(world, nullAt, [key, next]) - before.nulls;
    expect({ op, action, nulled }).toEqual({ op, action, nulled: refs });
  }
}

function orphans(world: World): number {
  return count(world.db, "SELECT count(*) AS n FROM pragma_foreign_key_check(?, 'main') WHERE fkid = ?", [
    world.child.name,
    world.link.id,
  ]);
}

export function checkForeignKey(db: DatabaseSyncLike, table: string, id: string): number {
  const link = foreignKeyOf(db, table, id);
  const to = parentColumn(db, link);
  db.exec('BEGIN');
  try {
    for (const steps of FK_SEQUENCES) {
      db.exec('SAVEPOINT sequence');
      const seeder = new Seeder(db);
      const p1 = new Map(seeder.row(link.parent));
      const p2Key = seeder.row(link.parent).get(to) ?? null;
      const c0 = new Map(seeder.row(table, new Map([[link.from, p1.get(to) ?? null]])));
      const world: World = {
        db,
        child: layoutOf(db, table),
        parent: layoutOf(db, link.parent),
        link,
        to,
        seeder,
        p1,
        p2Key,
        c0,
        minted: 0,
        soleKey: soleKeyOf(db, table, link.from),
      };
      for (const step of steps) {
        if (step.op === 'insert' || step.op === 'repoint') pointAt(world, step.op, step.target);
        else changeParent(world, step.op);
        expect({ steps, orphans: orphans(world) }).toEqual({ steps, orphans: 0 });
      }
      db.exec('ROLLBACK TO sequence');
      db.exec('RELEASE sequence');
    }
  } finally {
    db.exec('ROLLBACK');
  }
  return FK_SEQUENCES.length;
}
