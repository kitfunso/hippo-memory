// Only a missing fts5 module may mark full-text search unavailable; a busy or locked open must leave the flag alone.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { getMeta } from '../../src/db/meta.js';
import { MEMORIES_FTS_DDL } from '../../src/db/fts-index.js';
import { runMigrations } from '../../src/db/migrate.js';
import type { DatabaseSyncLike } from '../../src/db/sqlite.js';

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
  return { db, failFtsWith: (m: string) => (message = m) };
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
