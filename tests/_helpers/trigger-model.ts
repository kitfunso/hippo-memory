import { expect } from 'vitest';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import { insertSql, layoutOf, present, Seeder, whereKey, type Row } from './schema-fill.js';
import { attempt, rolledBack, type SqlParam } from './schema-stores.js';

export const OTHER_TENANT = 'other';
export const FK_BLOCKED = 'FOREIGN KEY constraint failed';

export interface Tally {
  allowed: number;
  readonly raised: Set<string>;
}

export interface TriggerModel {
  readonly messages: readonly string[];
  readonly drive: (db: DatabaseSyncLike) => Promise<Tally>;
}

export interface Write {
  readonly error: string | null;
  readonly landed: boolean;
}

export interface Verdict {
  readonly reason: string | null;
  readonly write: Write;
}

export function raisedBy(sql: string): string[] {
  return [...sql.matchAll(/RAISE\s*\(\s*ABORT\s*,\s*'((?:[^']|'')*)'\s*\)/gi)].map((match) =>
    match[1]!.replaceAll("''", "'"),
  );
}

function inCase<T>(db: DatabaseSyncLike, run: () => T): T {
  db.exec('SAVEPOINT model_case');
  try {
    return run();
  } finally {
    db.exec('ROLLBACK TO model_case');
    db.exec('RELEASE model_case');
  }
}

export interface GuardSpec<W, C> {
  readonly messages: ReadonlyMap<string, string>;
  readonly blocked?: ReadonlyMap<string, string>;
  readonly cases: readonly C[];
  readonly setup: (seeder: Seeder) => W;
  readonly run: (db: DatabaseSyncLike, seeder: Seeder, world: W, c: C) => Verdict;
}

export function guard<W, C>(spec: GuardSpec<W, C>): TriggerModel {
  const expectedOf = (reason: string | null): string | null => {
    if (reason === null) return null;
    const message =
      spec.messages.get(reason) ?? spec.blocked?.get(reason) ?? (reason === 'fk' ? FK_BLOCKED : undefined);
    if (message === undefined) throw new Error(`the model names no message for ${reason}`);
    return message;
  };
  return {
    messages: [...new Set(spec.messages.values())],
    drive: async (db) => {
      const tally: Tally = { allowed: 0, raised: new Set() };
      rolledBack(db, () => {
        const seeder = new Seeder(db);
        const world = spec.setup(seeder);
        for (const c of spec.cases) {
          inCase(db, () => {
            const { reason, write } = spec.run(db, seeder, world, c);
            const expected = expectedOf(reason);
            expect({ c, error: write.error }).toEqual({ c, error: expected });
            if (reason === null) {
              expect({ c, landed: write.landed }).toEqual({ c, landed: true });
              tally.allowed += 1;
            } else if (spec.messages.has(reason)) tally.raised.add(expected!);
          });
        }
      });
      return tally;
    },
  };
}

export function derived<C>(
  cases: readonly C[],
  run: (db: DatabaseSyncLike, seeder: Seeder, c: C) => void,
): TriggerModel {
  return {
    messages: [],
    drive: async (db) => {
      const tally: Tally = { allowed: 0, raised: new Set() };
      rolledBack(db, () => {
        const seeder = new Seeder(db);
        for (const c of cases) {
          inCase(db, () => run(db, seeder, c));
          tally.allowed += 1;
        }
      });
      return tally;
    },
  };
}

function oneRowChanged(db: DatabaseSyncLike): boolean {
  // SAFETY: the SELECT names one INTEGER column, n.
  return (db.prepare('SELECT changes() AS n').get() as { n: number }).n === 1;
}

export function insertInto(db: DatabaseSyncLike, table: string, row: Row): Write {
  const layout = layoutOf(db, table);
  const error = attempt(
    db,
    insertSql(layout),
    layout.columns.map((column) => row.get(column.name) ?? null),
  );
  return { error, landed: error === null && oneRowChanged(db) && present(db, table, row, row) };
}

export function updateOf(db: DatabaseSyncLike, table: string, row: Row, set: Row): Write {
  const where = whereKey(layoutOf(db, table), row);
  const names = [...set.keys()].map((name) => `"${name}" = ?`).join(', ');
  const error = attempt(db, `UPDATE main."${table}" SET ${names} WHERE ${where.sql}`, [
    ...set.values(),
    ...where.values,
  ]);
  return { error, landed: error === null && oneRowChanged(db) && present(db, table, new Map([...row, ...set]), set) };
}

export function deleteOf(db: DatabaseSyncLike, table: string, row: Row): Write {
  const where = whereKey(layoutOf(db, table), row);
  const error = attempt(db, `DELETE FROM main."${table}" WHERE ${where.sql}`, where.values);
  return { error, landed: error === null && oneRowChanged(db) && !present(db, table, row, new Map()) };
}

export function product<A, B>(as: readonly A[], bs: readonly B[]): [A, B][] {
  return as.flatMap((a) => bs.map((b): [A, B] => [a, b]));
}

export const given = (entries: readonly (readonly [string, SqlParam])[]): Row => new Map(entries);
