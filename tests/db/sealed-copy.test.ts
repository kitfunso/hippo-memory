import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SealedCopies, type SealedSource } from '../../src/db/sealed-copy.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { makeRoot } from '../_helpers/make-root.js';

function write(file: string, sql: string): void {
  const db = new DatabaseSync(file);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

function fold(file: string): void {
  write(file, 'PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE');
}

function rows(source: SealedSource): number {
  const db = new DatabaseSync(source.file, { readOnly: true });
  try {
    const row = db.prepare('SELECT count(*) AS n FROM t').get();
    return Number(row?.['n']);
  } finally {
    db.close();
  }
}

describe('SealedCopies', () => {
  it('reads a copy that follows the store, leaves its folder alone and removes the copies at clear', () => {
    const dir = makeRoot('sealed-copy', { init: false });
    const file = join(dir, 'hippo.db');
    write(file, 'PRAGMA journal_mode = WAL; CREATE TABLE t (b BLOB); INSERT INTO t VALUES (randomblob(64))');
    const before = readdirSync(dir);
    const copies = new SealedCopies();
    const first = copies.sourceFor(file, fold);
    expect(first.copy).toBe(true);
    expect(rows(first)).toBe(1);
    expect(copies.sourceFor(file, fold)).toEqual(first);
    write(file, 'INSERT INTO t VALUES (randomblob(65536))');
    const second = copies.sourceFor(file, fold);
    expect(second.file).not.toBe(first.file);
    expect(rows(second)).toBe(2);
    expect(existsSync(dirname(first.file))).toBe(false);
    expect(readdirSync(dir)).toEqual(before);
    copies.clear();
    expect(existsSync(dirname(second.file))).toBe(false);
  });
});
