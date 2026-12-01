import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkCheck,
  checkNotNull,
  checkUnique,
  listedText,
  parseSchemaKey,
  uniqueKeyOf,
} from '../_helpers/schema-checks.js';
import { checkForeignKey, foreignKeyOf } from '../_helpers/schema-fk-checks.js';
import { hash8 } from '../../scripts/invariants/lib.mjs';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { onStore, storesOfEveryKind, type KindStore } from '../_helpers/schema-stores.js';

type CatalogueRow = { key?: string; source: string; statement: string };

// SAFETY: tests/invariants/catalogue.test.ts holds the catalogue to this shape.
const catalogue = JSON.parse(readFileSync(join(import.meta.dirname, 'catalogue.json'), 'utf8')) as CatalogueRow[];
const rows = catalogue.filter((row) => row.source === 'schema');
const keys = rows.map((row) => row.key!);
const statements = new Map(rows.map((row) => [row.key!, row.statement]));

const stores = storesOfEveryKind('schema-invariants');

function catalogueDeleteAction(key: string): string {
  const action = /; on delete: ([A-Z ]+)$/.exec(statements.get(key)!)?.[1];
  if (action === undefined) throw new Error(`the catalogue names no delete action for ${key}`);
  return action;
}

function holds(store: KindStore, key: string): void {
  const parsed = parseSchemaKey(key);
  const { db } = store;
  expect(listedText(db, key)).toBeDefined();
  expect(listedText(db, key)).toBe(listedText(stores()[0]!.db, key));
  if (parsed.kind === 'fk') {
    expect(foreignKeyOf(db, parsed.table, parsed.id).onDelete).toBe(catalogueDeleteAction(key));
  }
  if (parsed.kind === 'notnull') checkNotNull(db, parsed.table, parsed.id);
  else if (parsed.kind === 'fk') checkForeignKey(db, parsed.table, parsed.id);
  else if (parsed.kind === 'check') checkCheck(db, parsed.table, parsed.id);
  else checkUnique(db, uniqueKeyOf(db, parsed));
}

describe('every schema constraint holds on a fresh store and on a store migrated from v1', () => {
  for (const key of keys) {
    it(key, async () => {
      for (const store of stores()) await onStore(store.kind, () => holds(store, key));
    });
  }
});

describe('each schema runner fails on a connection that does not enforce its constraint', () => {
  const loose = (): DatabaseSyncLike => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE parent (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE child (
        id INTEGER PRIMARY KEY,
        name TEXT,
        code TEXT,
        parent_id TEXT REFERENCES parent(id),
        level INTEGER NOT NULL DEFAULT 0 CHECK (level BETWEEN 0 AND 2)
      );
    `);
    return db;
  };

  it('fails the NOT NULL and key runners on a table that lacks the constraint', () => {
    const db = loose();
    expect(() => checkNotNull(db, 'child', 'name')).toThrow();
    expect(() => checkUnique(db, { table: 'child', parts: ['code'], where: '1' })).toThrow();
    db.close();
  });

  it('passes the CHECK runner on a named CHECK, whose error names the constraint, and fails it with CHECK ignored', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(
      'CREATE TABLE gauge (id INTEGER PRIMARY KEY, level INTEGER CONSTRAINT level_range CHECK (level BETWEEN 0 AND 2))',
    );
    const level = hash8('level BETWEEN 0 AND 2');
    expect(checkCheck(db, 'gauge', level)).toBeGreaterThan(0);
    db.exec('PRAGMA ignore_check_constraints = ON');
    expect(() => checkCheck(db, 'gauge', level)).toThrow();
    db.close();
  });

  it('fails the foreign key runner with foreign keys off, and the CHECK runner with CHECK ignored', () => {
    const db = loose();
    db.exec('PRAGMA foreign_keys = OFF');
    expect(() => checkForeignKey(db, 'child', 'parent_id->parent(id)')).toThrow();
    db.exec('PRAGMA foreign_keys = ON');
    expect(checkForeignKey(db, 'child', 'parent_id->parent(id)')).toBeGreaterThan(0);
    const level = hash8('level BETWEEN 0 AND 2');
    db.exec('PRAGMA ignore_check_constraints = ON');
    expect(() => checkCheck(db, 'child', level)).toThrow();
    db.exec('PRAGMA ignore_check_constraints = OFF');
    expect(checkCheck(db, 'child', level)).toBeGreaterThan(0);
    db.close();
  });
});
