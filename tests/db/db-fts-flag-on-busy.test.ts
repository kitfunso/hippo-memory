// Only a missing fts5 module may mark full-text search unavailable; a busy or locked open must leave the flag alone.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { getMeta } from '../../src/db/meta.js';
import { isFtsMissing, MEMORIES_FTS_DDL } from '../../src/db/fts-index.js';
import { runMigrations } from '../../src/db/migrate.js';
import type { DatabaseSyncLike } from '../../src/db/sqlite.js';
import { both, forAll, pick, str } from '../_helpers/property.js';

const require = createRequire(import.meta.url);
// SAFETY: node:sqlite has no bundled types; this cast mirrors src/db/sqlite.ts's boundary.
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (path: string) => DatabaseSyncLike };

/** A migrated in-memory store with the flag at '1'; `failFtsWith` makes the next full-text DDL throw, and a deleted meta default forces the slow open path. */
function healthyStore() {
  const raw = new DatabaseSync(':memory:');
  let message: string | null = null;
  const db: DatabaseSyncLike = {
    exec: (sql) => {
      if (sql === MEMORIES_FTS_DDL && message !== null) throw new Error(message);
      raw.exec(sql);
    },
    prepare: (sql) => raw.prepare(sql),
    close: () => raw.close(),
    function: (name, options, fn) => raw.function(name, options, fn),
    aggregate: (name, options) => raw.aggregate(name, options),
  };
  runMigrations(db);
  expect(getMeta(db, 'fts5_available')).toBe('1');
  raw.exec(`DELETE FROM meta WHERE key = 'total_recalled'`);
  return { db, failFtsWith: (m: string | null) => (message = m) };
}

afterEach(() => vi.restoreAllMocks());

describe('the fts5_available flag on open', () => {
  it.each([
    ['stays 1 when the full-text DDL fails because the database is locked', 'database is locked', '1'],
    ['becomes 0 when the fts5 module is missing', 'no such module: fts5', '0'],
  ] as const)('%s', (_title, ddlError, expected) => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { db, failFtsWith } = healthyStore();
    failFtsWith(ddlError);
    runMigrations(db);
    expect(getMeta(db, 'fts5_available')).toBe(expected);
  });
});

describe('a full-text setup failure on open', () => {
  it('prints a warning that names the reason for any failure, and marks search unavailable only for a missing module', async () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    const { db, failFtsWith } = healthyStore();
    const reopen = (): void => {
      db.exec(`DELETE FROM meta WHERE key = 'total_recalled'`);
      runMigrations(db);
    };
    const reasons = [
      'no such module: fts5',
      'no such module: FTS5',
      'no such tokenizer: trigram',
      'database is locked',
      'disk I/O error',
      'database disk image is malformed',
    ];
    await forAll(102, 10, both(pick(reasons), str('abxyz', 0, 6)), ([reason, tail]) => {
      const message = `${reason}${tail}`;
      failFtsWith(null);
      reopen();
      lines.length = 0;
      failFtsWith(message);
      reopen();
      const warned = lines.some((line) => line.includes(message));
      const flagRight = getMeta(db, 'fts5_available') === (isFtsMissing(message) ? '0' : '1');
      const outcome = !warned ? 'no warning names the reason' : flagRight ? 'warned with the reason' : 'wrong flag';
      expect(outcome).toBe('warned with the reason');
    });
  });
});
