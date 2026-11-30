import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { rowsOfDb } from '../../scripts/invariants/schema-rows.mjs';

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
