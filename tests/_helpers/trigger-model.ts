import { expect } from 'vitest';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import { forAll, type Gen } from './property.js';
import { insertSql, Seeder, layoutOf, whereKey, type Row } from './schema-fill.js';
import { attempt, rolledBack, type SqlParam } from './schema-stores.js';

export const OTHER_TENANT = 'other';

export interface Tally {
  allowed: number;
  readonly raised: Set<string>;
}

export interface TriggerModel {
  readonly guard: boolean;
  readonly drive: (db: DatabaseSyncLike, messages: readonly string[], seed: number, runs: number) => Promise<Tally>;
}

export interface GuardResult {
  readonly reason: string | null;
  readonly error: string | null;
}

const FRAGMENTS = new Map([
  ['all-or-none', 'all-or-none'],
  ['needs-source', 'needs a memory or a source object'],
  ['kind', 'must equal the referenced memory kind'],
  ['tenant', 'must match memories.tenant_id'],
  ['decision', 'active/superseded decision '],
  ['policy', 'active/superseded policy '],
  ['customer', 'active/superseded customer_note '],
  ['project', 'active/superseded project_brief '],
  ['from', 'from_entity tenant'],
  ['to', 'to_entity tenant'],
]);

export function messageFor(messages: readonly string[], reason: string): string {
  if (messages.length === 1) return messages[0]!;
  const fragment = FRAGMENTS.get(reason) ?? reason;
  const found = messages.filter((message) => message.includes(fragment));
  if (found.length !== 1) throw new Error(`no single RAISE message of this trigger says ${fragment}`);
  return found[0]!;
}

export function raisedBy(sql: string): string[] {
  return [...sql.matchAll(/RAISE\s*\(\s*ABORT\s*,\s*'((?:[^']|'')*)'\s*\)/gi)].map((match) =>
    match[1]!.replaceAll("''", "'"),
  );
}

export function guard<C>(gen: Gen<C>, run: (db: DatabaseSyncLike, c: C) => GuardResult): TriggerModel {
  return {
    guard: true,
    drive: async (db, messages, seed, runs) => {
      const tally: Tally = { allowed: 0, raised: new Set() };
      await forAll(seed, runs, gen, (c) =>
        rolledBack(db, () => {
          const { reason, error } = run(db, c);
          if (reason === null) {
            expect(messages).not.toContain(error);
            tally.allowed += 1;
          } else {
            expect(error).toBe(messageFor(messages, reason));
            tally.raised.add(error!);
          }
        }),
      );
      return tally;
    },
  };
}

export function derived<C>(gen: Gen<C>, run: (db: DatabaseSyncLike, c: C) => void): TriggerModel {
  return {
    guard: false,
    drive: async (db, _messages, seed, runs) => {
      const tally: Tally = { allowed: 0, raised: new Set() };
      await forAll(seed, runs, gen, (c) =>
        rolledBack(db, () => {
          run(db, c);
          tally.allowed += 1;
        }),
      );
      return tally;
    },
  };
}

export function insertInto(db: DatabaseSyncLike, table: string, row: Row): string | null {
  const layout = layoutOf(db, table);
  return attempt(
    db,
    insertSql(layout),
    layout.columns.map((column) => row.get(column.name) ?? null),
  );
}

export function updateOf(db: DatabaseSyncLike, table: string, row: Row, set: Row): string | null {
  const layout = layoutOf(db, table);
  const where = whereKey(layout, row);
  const names = [...set.keys()].map((name) => `"${name}" = ?`).join(', ');
  return attempt(db, `UPDATE "${table}" SET ${names} WHERE ${where.sql}`, [...set.values(), ...where.values]);
}

export const given = (entries: readonly (readonly [string, SqlParam])[]): Row => new Map(entries);

export function seeded(db: DatabaseSyncLike): Seeder {
  return new Seeder(db);
}
