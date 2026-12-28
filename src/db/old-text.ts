// What a removed or cut text of an older hippo leaves in a store's file, and the end of it. Only
// `hippo sleep` runs the two mends, since each can hold the write lock longer than a hook waits.
import { TARGET_HOLD_MS } from '../base/util/write-budget.js';
import { rebuildTrigramIndex } from './fts-index.js';
import { getMeta, isFtsAvailable, META_KEY, setMeta } from './meta.js';
import type { DatabaseSyncLike } from './sqlite.js';

function lastRowid(db: DatabaseSyncLike): number | null {
  // SAFETY: max() answers one row.
  return (db.prepare('SELECT max(rowid) AS n FROM memories').get() as { n: number | null }).n;
}

/** Writes the store's file anew, once: a hippo before `secure_delete` left each removed text in the
 * file's free space. */
export function dropFreedText(db: DatabaseSyncLike): void {
  if (getMeta(db, META_KEY.freedTextDropped) === '1') return;
  const before = lastRowid(db);
  db.exec('VACUUM');
  // SQLite may number the rows anew, and the part-word index finds its text by that number.
  if (lastRowid(db) !== before && isFtsAvailable(db)) rebuildTrigramIndex(db);
  setMeta(db, META_KEY.freedTextDropped, '1');
}

/** Empties the write-ahead log, which holds a removed text until later writes take its place. A
 * reader can keep it back; the checkpoint after that one then does it. */
export function emptyWal(db: DatabaseSyncLike): void {
  // SAFETY: PRAGMA busy_timeout always answers one row.
  const { timeout } = db.prepare('PRAGMA busy_timeout').get() as { timeout: number };
  // The wait for a reader holds every writer back, so it is a short one.
  db.exec(`PRAGMA busy_timeout = ${TARGET_HOLD_MS}`);
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
  }
}
