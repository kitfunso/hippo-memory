import { afterAll, describe, expect, it } from 'vitest';
import { rowsOfDb } from '../../scripts/invariants/schema-rows.mjs';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { checkNotNull } from '../_helpers/schema-checks.js';
import { layoutOf, Seeder } from '../_helpers/schema-fill.js';

const db = new DatabaseSync(':memory:');
afterAll(() => db.close());

db.exec(`
  CREATE TABLE loose (k TEXT PRIMARY KEY, v TEXT);
  CREATE TABLE strict_pk (k TEXT PRIMARY KEY NOT NULL);
  CREATE TABLE no_rowid (k TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TABLE alias (id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE desc_key (id INTEGER PRIMARY KEY DESC, name TEXT);
  CREATE TABLE int_key (id INT PRIMARY KEY, name TEXT);
  CREATE TABLE uniq (x TEXT UNIQUE, y TEXT NOT NULL UNIQUE);
  CREATE TABLE parent (id INTEGER PRIMARY KEY, a TEXT NOT NULL, b TEXT NOT NULL, UNIQUE (a, b));
  CREATE TABLE child (
    id INTEGER PRIMARY KEY,
    p INTEGER REFERENCES parent (id),
    q INTEGER NOT NULL REFERENCES parent (id),
    a TEXT,
    b TEXT,
    FOREIGN KEY (a, b) REFERENCES parent (a, b)
  );
  CREATE TABLE guarded (n INTEGER CHECK (n > 0));
  CREATE TABLE shadowed (k TEXT NOT NULL);
  CREATE TEMP TABLE shadowed (z TEXT NOT NULL);
  CREATE TABLE gen (a INTEGER, g INTEGER GENERATED ALWAYS AS (a + 1) NOT NULL);
  CREATE TABLE named (id INTEGER PRIMARY KEY, name TEXT, at INTEGER);
  CREATE UNIQUE INDEX named_lower ON named(lower(name) COLLATE NOCASE DESC, at);
  CREATE UNIQUE INDEX named_open ON named(name) WHERE at IS NOT NULL;
  CREATE UNIQUE INDEX named_paren ON named(at) WHERE(at > 0);
  CREATE UNIQUE INDEX named_text ON named(name || 'a COLLATE b');
  CREATE UNIQUE INDEX named_folded ON named(name || 'x' COLLATE NOCASE DESC);
  CREATE TABLE joined (id INTEGER PRIMARY KEY, name TEXT, "desc" TEXT, "asc" TEXT);
  CREATE UNIQUE INDEX joined_desc ON joined(name||desc);
  CREATE UNIQUE INDEX joined_asc ON joined(name||asc ASC);
  CREATE TABLE folds (id INTEGER PRIMARY KEY, name TEXT);
  CREATE UNIQUE INDEX folds_a ON folds(name='A'COLLATE NOCASE);
`);

const statements = rowsOfDb(db).map((row: { text: string }) => row.text);

describe('the schema lister states a key or a foreign key only as far as the schema guarantees it', () => {
  it('says non-NULL key tuples occur at most once for a PRIMARY KEY that can hold NULL', () => {
    expect(statements).toContain('loose holds at most one row for each key (k) that has no NULL part');
  });

  it('drops that limit when NOT NULL, WITHOUT ROWID or the rowid alias rules NULL out', () => {
    expect(statements).toContain('strict_pk holds at most one row for each key (k)');
    expect(statements).toContain('no_rowid holds at most one row for each key (k)');
    expect(statements).toContain('alias holds at most one row for each key (id)');
  });

  it('keeps the limit for INTEGER PRIMARY KEY DESC and INT PRIMARY KEY, which SQLite does not make a rowid alias', () => {
    expect(statements).toContain('desc_key holds at most one row for each key (id) that has no NULL part');
    expect(statements).toContain('int_key holds at most one row for each key (id) that has no NULL part');
    db.exec('INSERT INTO desc_key (id) VALUES (NULL); INSERT INTO desc_key (id) VALUES (NULL);');
    expect(db.prepare('SELECT count(*) AS n FROM desc_key WHERE id IS NULL').get()).toEqual({ n: 2 });
  });

  it('applies the same limit to a UNIQUE column that can hold NULL', () => {
    expect(statements).toContain('uniq holds at most one row for each key (x) that has no NULL part');
    expect(statements).toContain('uniq holds at most one row for each key (y)');
  });

  it('says a nullable foreign key needs a parent only when its columns are not NULL', () => {
    expect(statements).toContain('child(p) when p is not NULL, names a row of parent(id); on delete: NO ACTION');
    expect(statements).toContain(
      'child(a,b) when none of a, b is NULL, names a row of parent(a,b); on delete: NO ACTION',
    );
  });

  it('says a foreign key on NOT NULL columns always needs a parent', () => {
    expect(statements).toContain('child(q) always names a row of parent(id); on delete: NO ACTION');
  });

  it('says a CHECK is never false, since a CHECK passes on NULL', () => {
    expect(statements).toContain('guarded never holds a row for which CHECK (n > 0) is false');
  });
});

describe('the schema lister and the schema fill read the same columns and keys', () => {
  it('reads the main schema only, so a temp table of the same name changes neither', () => {
    expect(statements).toContain('shadowed.k is never NULL');
    expect(statements.filter((text: string) => text.startsWith('shadowed.z'))).toEqual([]);
    expect(layoutOf(db, 'shadowed').columns.map((column) => column.name)).toEqual(['k']);
  });

  it('parses an index part against the main table when a temp table of the same name exists', () => {
    const local = new DatabaseSync(':memory:');
    try {
      local.exec(`
        CREATE TABLE kept (k TEXT);
        CREATE UNIQUE INDEX kept_lower ON kept(lower(k) DESC);
        CREATE TEMP TABLE kept (z TEXT);
      `);
      expect(rowsOfDb(local).map((row: { text: string }) => row.text)).toContain(
        'kept holds at most one row for each key (lower(k)) that has no NULL part',
      );
    } finally {
      local.close();
    }
  });

  it('writes and reads the main table when a temp table of the same name exists', () => {
    db.exec('SAVEPOINT shadowed_seed');
    try {
      const row = new Seeder(db).row('shadowed');
      expect(db.prepare('SELECT k FROM main.shadowed').all()).toEqual([{ k: row.get('k') }]);
    } finally {
      db.exec('ROLLBACK TO shadowed_seed');
      db.exec('RELEASE shadowed_seed');
    }
  });

  it('lists a generated column, which the fill knows but never writes', () => {
    expect(statements).toContain('gen.g is never NULL');
    const layout = layoutOf(db, 'gen');
    expect([layout.columns.map((column) => column.name), [...layout.generated]]).toEqual([['a'], ['g']]);
    expect(new Seeder(db).row('gen', new Map([['a', 1]])).get('a')).toBe(1);
    expect(() => checkNotNull(db, 'gen', 'g')).toThrow(/generated/);
  });

  it('keeps an expression part of a unique index, and states the WHERE of a partial one', () => {
    expect(statements).toContain(
      'named holds at most one row for each key (lower(name) COLLATE NOCASE, at) that has no NULL part',
    );
    expect(statements).toContain(
      'named holds at most one row for each key (name) that has no NULL part, among the rows where at IS NOT NULL',
    );
    expect([...layoutOf(db, 'named').uniqueColumns].sort()).toEqual(['at', 'name']);
  });

  it('reads a WHERE written with no space before its parenthesis', () => {
    expect(statements).toContain(
      'named holds at most one row for each key (at) that has no NULL part, among the rows where (at > 0)',
    );
  });

  it('strips a last ASC or DESC only where SQLite parses it as a sort order, and keeps a column of that name', () => {
    expect(statements).toEqual(
      expect.arrayContaining([
        'joined holds at most one row for each key (name||desc) that has no NULL part',
        'joined holds at most one row for each key (name||asc) that has no NULL part',
      ]),
    );
  });

  it('keeps every COLLATE in an expression part, since a COLLATE can change the key', () => {
    expect(statements).toEqual(
      expect.arrayContaining([
        "named holds at most one row for each key (name || 'a COLLATE b') that has no NULL part",
        "named holds at most one row for each key (name || 'x' COLLATE NOCASE) that has no NULL part",
        "folds holds at most one row for each key (name='A'COLLATE NOCASE) that has no NULL part",
      ]),
    );
  });
});
