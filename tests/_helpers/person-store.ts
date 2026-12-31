// Another program beside a test's own handle, and the rows of a whole store as text.
import { join } from 'node:path';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { RequestStores } from '../../src/db/index.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { listTableNames, tableColumns } from '../../src/db/tables.js';
import { writeEntryIn } from '../../src/store/sqlite/fixtures.js';
import { storeFilesOf } from './env-global-opens.js';
import { onHandle } from './test-session.js';

/** Each row of every table that a delete may change, or of the tables that `only` names. */
export function dump(root: string, only = /^(?!meta$|audit_log$|memories_(fts|trigram))/): Record<string, string[]> {
  return onHandle(root, (db) =>
    Object.fromEntries(
      listTableNames(db)
        .filter((name) => only.test(name))
        .map((table) => {
          const cols = [...tableColumns(db, table)].map((c) => `quote("${c}")`).join(` || ',' || `);
          // SAFETY: the SELECT names one TEXT column.
          const rows = db.prepare(`SELECT ${cols} AS r FROM "${table}" ORDER BY 1`).all() as { r: string }[];
          return [table, rows.map((row) => row.r)];
        }),
    ),
  );
}

/** Runs `write` on the next BEGIN IMMEDIATE of this store's handle, `times` times. */
export function beforeLock(root: string, write: (nth: number) => void, times: number): () => number {
  let seen = 0;
  onHandle(root, (db) => {
    const exec = db.exec.bind(db);
    db.exec = (sql) => {
      if (/BEGIN IMMEDIATE/.test(sql) && seen < times) write((seen += 1));
      return exec(sql);
    };
  });
  return () => seen;
}

export function secondConnection(root: string) {
  const db = new DatabaseSync(join(root, 'hippo.db'));
  db.exec('PRAGMA busy_timeout = 0');
  return db;
}

/** A save by another program, which this test's handle sees as a commit that is not its own. */
export function writeEntryElsewhere(root: string, entry: MemoryEntry): void {
  const session = new RequestStores();
  try {
    writeEntryIn(storeFilesOf(root, { session }), entry);
  } finally {
    session.close();
  }
}
