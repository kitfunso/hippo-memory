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

function claimedWhere(key: string): string {
  return /, among the rows where (.+)$/.exec(statements.get(key)!)?.[1] ?? '1';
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
  else checkUnique(db, { ...uniqueKeyOf(db, parsed), where: claimedWhere(key) });
}

describe('every schema constraint holds on a fresh store and on a store migrated from v1', () => {
  for (const key of keys) {
    it(key, async () => {
      for (const store of stores()) await onStore(store.kind, () => holds(store, key));
    });
  }
});

describe('each schema runner fails on a connection that does not enforce its constraint', () => {
  const LOOSE = `
    CREATE TABLE parent (id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE child (
      id INTEGER PRIMARY KEY,
      name TEXT,
      code TEXT,
      parent_id TEXT REFERENCES parent(id),
      level INTEGER NOT NULL DEFAULT 0 CHECK (level BETWEEN 0 AND 2)
    );
  `;
  const CALLS = `
    CREATE TABLE calls (id INTEGER PRIMARY KEY, sess TEXT NOT NULL, tool TEXT, turn INTEGER);
    CREATE UNIQUE INDEX calls_tool ON calls(sess, tool) WHERE tool IS NOT NULL AND turn IS NOT NULL;
    CREATE TABLE full_calls (id INTEGER PRIMARY KEY, sess TEXT NOT NULL, tool TEXT, turn INTEGER);
    CREATE UNIQUE INDEX full_calls_tool ON full_calls(sess, tool);
    CREATE TABLE named (id INTEGER PRIMARY KEY, name TEXT);
    CREATE UNIQUE INDEX named_lower ON named(lower(name));
    CREATE TABLE requests (id INTEGER PRIMARY KEY, tenant TEXT NOT NULL, request TEXT);
    CREATE UNIQUE INDEX full_requests ON requests(tenant, request);
    CREATE TABLE lengths (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE UNIQUE INDEX name_length ON lengths(length(name));
    CREATE TABLE flags (id INTEGER PRIMARY KEY, name TEXT);
    CREATE UNIQUE INDEX one_set ON flags(name IS NOT NULL);
    CREATE TABLE blobs (id INTEGER PRIMARY KEY, name TEXT);
    CREATE UNIQUE INDEX blob_name ON blobs(CAST(name AS BLOB));
    CREATE TABLE joined (id INTEGER PRIMARY KEY, name TEXT, "desc" TEXT);
    CREATE UNIQUE INDEX joined_desc ON joined(name||desc);
    CREATE TABLE folds (id INTEGER PRIMARY KEY, name TEXT);
    CREATE UNIQUE INDEX folds_a ON folds(name='NAME-K1'COLLATE NOCASE);
  `;
  const BLOCK_OPEN = '/'.concat('*');
  const BLOCK_CLOSE = '*'.concat('/');

  function withDb(sql: string, run: (db: DatabaseSyncLike) => void): void {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(sql);
      run(db);
    } finally {
      db.close();
    }
  }

  it('fails the NOT NULL and key runners on a table that lacks the constraint', () => {
    withDb(LOOSE, (db) => {
      expect(() => checkNotNull(db, 'child', 'name')).toThrow();
      expect(() => checkUnique(db, { table: 'child', parts: ['code'], where: '1' })).toThrow();
    });
  });

  it('passes the key runner on a partial index, and fails it on a full index the claim calls partial', () => {
    withDb(CALLS, (db) => {
      const claimed = 'tool IS NOT NULL AND turn IS NOT NULL';
      const partial = uniqueKeyOf(db, parseSchemaKey('schema:calls:unique-index:calls_tool'));
      expect(partial.where).toBe(claimed);
      expect(checkUnique(db, partial).outside).toBeGreaterThan(0);
      const full = uniqueKeyOf(db, parseSchemaKey('schema:full_calls:unique-index:full_calls_tool'));
      expect(() => checkUnique(db, { ...full, where: claimed })).toThrow();
    });
  });

  it('fails when the live index has no WHERE, though NULL keys look like rows outside the claimed one', () => {
    withDb(CALLS, (db) => {
      const full = uniqueKeyOf(db, parseSchemaKey('schema:requests:unique-index:full_requests'));
      expect(() => checkUnique(db, { ...full, where: 'request IS NOT NULL' })).toThrow(/full_requests/);
    });
  });

  it('parks the update row on a key whose evaluated value no pair writes', () => {
    withDb(CALLS, (db) => {
      const key = uniqueKeyOf(db, parseSchemaKey('schema:lengths:unique-index:name_length'));
      expect(checkUnique(db, key).refused).toBeGreaterThan(0);
    });
  });

  it('parks each update row on a key free of the first row, for an index with only two key values', () => {
    withDb(CALLS, (db) => {
      const key = uniqueKeyOf(db, parseSchemaKey('schema:flags:unique-index:one_set'));
      expect(checkUnique(db, key)).toEqual({ pairs: 18, refused: 10, outside: 0 });
    });
  });

  it('proves an index whose part ends in a column named desc, or holds a COLLATE that changes the key', () => {
    withDb(CALLS, (db) => {
      const refused = ['joined:unique-index:joined_desc', 'folds:unique-index:folds_a'].map(
        (id) => checkUnique(db, uniqueKeyOf(db, parseSchemaKey(`schema:${id}`))).refused,
      );
      expect(refused.map((n) => n > 0)).toEqual([true, true]);
    });
  });

  it('compares BLOB keys by their bytes, as the index does', () => {
    withDb(CALLS, (db) => {
      const key = uniqueKeyOf(db, parseSchemaKey('schema:blobs:unique-index:blob_name'));
      expect(checkUnique(db, key).refused).toBeGreaterThan(0);
    });
  });

  it('passes the key runner on an expression index, whose error names the index', () => {
    withDb(CALLS, (db) => {
      const key = uniqueKeyOf(db, parseSchemaKey('schema:named:unique-index:named_lower'));
      expect(key.parts).toEqual(['lower(name)']);
      expect(checkUnique(db, key).refused).toBeGreaterThan(0);
    });
  });

  it('passes the CHECK runner on a named CHECK, whose error names the constraint, and fails it with CHECK ignored', () => {
    const gauge = `CREATE TABLE gauge (
      id INTEGER PRIMARY KEY,
      note TEXT DEFAULT 'CONSTRAINT quoted CHECK (1)',
      ${BLOCK_OPEN} CONSTRAINT hidden CHECK (0) ${BLOCK_CLOSE}
      level INTEGER CONSTRAINT level_range CHECK (level BETWEEN 0 AND 2)
    )`;
    withDb(gauge, (db) => {
      const level = hash8('level BETWEEN 0 AND 2');
      expect(checkCheck(db, 'gauge', level)).toBeGreaterThan(0);
      db.exec('PRAGMA ignore_check_constraints = ON');
      expect(() => checkCheck(db, 'gauge', level)).toThrow();
    });
  });

  it('passes the CHECK runner on a table whose generated column comes before the checked one', () => {
    const scaled = `CREATE TABLE scaled (
      id INTEGER PRIMARY KEY,
      twice INTEGER GENERATED ALWAYS AS (level * 2),
      level INTEGER CHECK (level BETWEEN 0 AND 2)
    )`;
    withDb(scaled, (db) => {
      expect(checkCheck(db, 'scaled', hash8('level BETWEEN 0 AND 2'))).toBeGreaterThan(0);
    });
  });

  it('probes the main tables when temp tables of the same names shadow the parent and the child', () => {
    withDb(LOOSE, (db) => {
      db.exec(`CREATE TEMP TABLE parent (id TEXT);
        CREATE TEMP TABLE child (id INTEGER PRIMARY KEY, name TEXT, code TEXT, parent_id TEXT, level INTEGER)`);
      expect(checkForeignKey(db, 'child', 'parent_id->parent(id)')).toBeGreaterThan(0);
    });
  });

  it('fails the foreign key runner with foreign keys off, and the CHECK runner with CHECK ignored', () => {
    withDb(LOOSE, (db) => {
      db.exec('PRAGMA foreign_keys = OFF');
      expect(() => checkForeignKey(db, 'child', 'parent_id->parent(id)')).toThrow();
      db.exec('PRAGMA foreign_keys = ON');
      expect(checkForeignKey(db, 'child', 'parent_id->parent(id)')).toBeGreaterThan(0);
      const level = hash8('level BETWEEN 0 AND 2');
      db.exec('PRAGMA ignore_check_constraints = ON');
      expect(() => checkCheck(db, 'child', level)).toThrow();
      db.exec('PRAGMA ignore_check_constraints = OFF');
      expect(checkCheck(db, 'child', level)).toBeGreaterThan(0);
    });
  });
});
