// What a removed text leaves in a store's file outside its rows, and the end of it.
import { TARGET_HOLD_MS } from '../base/util/write-budget.js';
import { rebuildTrigramIndex } from './fts-index.js';
import { getMeta, isFtsAvailable, META_KEY, setMeta } from './meta.js';
import type { DatabaseSyncLike } from './sqlite.js';

/** Writes the store's file anew, once: a hippo before `secure_delete` left each removed text in the
 * file's free space. It holds the write lock longer than a hook waits, so no hook may ask for it. */
export function dropFreedText(db: DatabaseSyncLike): void {
  if (getMeta(db, META_KEY.freedTextDropped) === '1') return;
  db.exec('VACUUM');
  // SQLite may number the rows anew, and the part-word index finds its text by that number.
  if (isFtsAvailable(db)) rebuildTrigramIndex(db);
  setMeta(db, META_KEY.freedTextDropped, '1');
}

/** Empties the write-ahead log, which holds a removed text until later writes take its place. A
 * reader can keep it back: then this throws, and the next call empties it. */
export function emptyWal(db: DatabaseSyncLike): void {
  // SAFETY: PRAGMA busy_timeout always answers one row.
  const { timeout } = db.prepare('PRAGMA busy_timeout').get() as { timeout: number };
  // The wait for a reader holds every writer back, so it is a short one.
  db.exec(`PRAGMA busy_timeout = ${TARGET_HOLD_MS}`);
  try {
    // SAFETY: PRAGMA wal_checkpoint always answers one row, and tells of a reader there, not by an error.
    const { busy } = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number };
    if (busy) throw new Error('another command is still reading the store');
  } finally {
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
  }
}
