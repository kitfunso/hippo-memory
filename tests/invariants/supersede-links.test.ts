import { describe, expect, it } from 'vitest';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import { insertSql, layoutOf, Seeder } from '../_helpers/schema-fill.js';
import { attempt, onStore, rolledBack, storesOfEveryKind, type SqlParam } from '../_helpers/schema-stores.js';
import { given, insertInto, OTHER_TENANT } from '../_helpers/trigger-model.js';

const VERSIONED = ['customer_notes', 'decisions', 'policies', 'processes', 'project_briefs', 'skills'];

interface Chain {
  readonly old: SqlParam;
  readonly next: SqlParam;
  readonly stranger: SqlParam;
}

type Write = (db: DatabaseSyncLike, seeder: Seeder, table: string, chain: Chain) => string | null;

interface Step {
  readonly name: string;
  readonly lands: boolean;
  readonly write: Write;
}

const update =
  (set: string, values: (chain: Chain) => SqlParam[], ids: (chain: Chain) => SqlParam[]): Write =>
  (db, _seeder, table, chain) => {
    const marks = ids(chain).map(() => '?');
    return attempt(db, `UPDATE "${table}" SET ${set} WHERE id IN (${marks.join(', ')})`, [
      ...values(chain),
      ...ids(chain),
    ]);
  };

const insert =
  (to: keyof Chain): Write =>
  (db, seeder, table, chain) =>
    insertInto(
      db,
      table,
      seeder.values(
        table,
        given([
          ['memory_id', null],
          ['superseded_by', chain[to]],
        ]),
      ),
    ).error;

const moved = (): SqlParam[] => [OTHER_TENANT];

const STEPS: readonly Step[] = [
  { name: 'insert a row superseded by a row of the same tenant', lands: true, write: insert('next') },
  { name: 'insert a row superseded by a row of another tenant', lands: false, write: insert('stranger') },
  {
    name: 'move the superseded row to another tenant',
    lands: false,
    write: update('tenant_id = ?', moved, (c) => [c.old]),
  },
  {
    name: 'move the row it is superseded by to another tenant',
    lands: false,
    write: update('tenant_id = ?', moved, (c) => [c.next]),
  },
  {
    name: 'point the superseded row at a row of another tenant',
    lands: false,
    write: update(
      'superseded_by = ?',
      (c) => [c.stranger],
      (c) => [c.old],
    ),
  },
  {
    name: 'point the superseded row at a row of another tenant and move it there in one write',
    lands: true,
    write: update(
      'superseded_by = ?, tenant_id = ?',
      (c) => [c.stranger, OTHER_TENANT],
      (c) => [c.old],
    ),
  },
  {
    name: 'unlink the superseded row and move it to another tenant',
    lands: true,
    write: update('superseded_by = NULL, tenant_id = ?', moved, (c) => [c.old]),
  },
  {
    name: 'point the successor at itself and move it to another tenant in one write',
    lands: false,
    write: update('superseded_by = id, tenant_id = ?', moved, (c) => [c.next]),
  },
  {
    name: 'unlink the superseded row, then point the successor at itself and move it to another tenant',
    lands: true,
    write: (db, seeder, table, chain) =>
      update(
        'superseded_by = NULL',
        () => [],
        (c) => [c.old],
      )(db, seeder, table, chain) ??
      update('superseded_by = id, tenant_id = ?', moved, (c) => [c.next])(db, seeder, table, chain),
  },
  {
    name: 'move the whole chain in one write',
    lands: false,
    write: update('tenant_id = ?', moved, (c) => [c.old, c.next]),
  },
  {
    name: 'insert two rows in one write, the first superseded by the second, which is of another tenant',
    lands: false,
    write: (db, seeder, table) => {
      const layout = layoutOf(db, table);
      const later = seeder.values(
        table,
        given([
          ['memory_id', null],
          ['tenant_id', OTHER_TENANT],
        ]),
      );
      const first = seeder.values(
        table,
        given([
          ['memory_id', null],
          ['superseded_by', later.get('id')!],
        ]),
      );
      const values = [first, later].flatMap((row) => layout.columns.map((column) => row.get(column.name) ?? null));
      return attempt(db, `${insertSql(layout)}, (${layout.columns.map(() => '?').join(', ')})`, values);
    },
  },
];

function crossLinks(db: DatabaseSyncLike, table: string): number[] {
  // SAFETY: the SELECT names one INTEGER column, id.
  const rows = db
    .prepare(
      `SELECT a.id FROM "${table}" a JOIN "${table}" b ON b.id = a.superseded_by
       WHERE a.tenant_id IS NOT b.tenant_id ORDER BY a.id`,
    )
    .all() as { id: number }[];
  return rows.map((row) => row.id);
}

function chainOf(seeder: Seeder, table: string): Chain {
  const id = (pairs: [string, SqlParam][]): SqlParam =>
    seeder.row(table, given([['memory_id', null], ...pairs])).get('id')!;
  const next = id([]);
  return { next, old: id([['superseded_by', next]]), stranger: id([['tenant_id', OTHER_TENANT]]) };
}

interface Outcome {
  readonly table: string;
  readonly step: string;
  readonly lands: boolean;
  readonly error: string | null;
  readonly crossLinks: number[];
}

function outcomesOn(db: DatabaseSyncLike, table: string): Outcome[] {
  return rolledBack(db, () => {
    const seeder = new Seeder(db);
    const chain = chainOf(seeder, table);
    expect({ table, start: crossLinks(db, table) }).toEqual({ table, start: [] });
    return STEPS.map(({ name, lands, write }) => {
      db.exec('SAVEPOINT supersede_case');
      try {
        const error = write(db, seeder, table, chain);
        return { table, step: name, lands, error, crossLinks: crossLinks(db, table) };
      } finally {
        db.exec('ROLLBACK TO supersede_case');
        db.exec('RELEASE supersede_case');
      }
    });
  });
}

const stores = storesOfEveryKind('supersede-links');

describe('a superseded_by link never crosses a tenant, on a fresh store and on a store migrated from v1', () => {
  it('keeps every superseded_by link inside one tenant after each insert or update of the six versioned tables', async () => {
    for (const { kind, db } of stores()) {
      const outcomes = await onStore(kind, () => VERSIONED.flatMap((table) => outcomesOn(db, table)));
      expect(outcomes.filter((o) => o.crossLinks.length > 0)).toEqual([]);
      expect(outcomes.filter((o) => o.lands !== (o.error === null))).toEqual([]);
    }
  });
});
