// What a removed text leaves in a store's file outside its rows, and the end of it.
import { TARGET_HOLD_MS } from '../base/util/write-budget.js';
import { rebuildTrigramIndex } from './fts-index.js';
import { getMeta, isFtsAvailable, META_KEY, setMeta } from './meta.js';
import type { DatabaseSyncLike } from './sqlite.js';

/** Asks for the store's file to be written anew, by the removal itself or the next sleep of a person:
 * SQLite can leave a copy of a removed row in the unused part of a page, where no index merge
 * reaches it. */
export function markRewriteDue(db: DatabaseSyncLike): void {
  // A rewrite that was stopped keeps its trace: only the next one knows to rebuild the part-word index.
  db.prepare(
    `INSERT INTO meta(key, value) VALUES (?, 'due') ON CONFLICT(key) DO UPDATE ` +
      `SET value = iif(value LIKE 'started%', 'started, and due again', 'due')`,
  ).run(META_KEY.fileRewrite);
}

/** False while a removal's rewrite of the store's file waits, or was stopped. */
export const isFileRewritten = (db: DatabaseSyncLike): boolean =>
  ['', 'done'].includes(getMeta(db, META_KEY.fileRewrite));

function rowNumbers(db: DatabaseSyncLike): string {
  return String(
    db.prepare('SELECT group_concat(rowid || id) AS numbers FROM memories').get()?.numbers,
  );
}

/** The rewrite takes about half a second at this size; a hook waits one second for the lock. */
export const REWRITE_NOW_MAX_BYTES = 50_000_000;

function fileBytes(db: DatabaseSyncLike): number {
  const pages = Number(db.prepare('PRAGMA page_count').get()?.page_count);
  return pages * Number(db.prepare('PRAGMA page_size').get()?.page_size);
}

/** Writes the store's file anew, after a removal and once for a store of an older hippo, which left
 * each removed text in the file's free space. It holds the write lock, for longer the larger the
 * store is, so no hook may ask for it, and it throws on a file over `maxBytes`. */
export function rewriteFileIfDue(db: DatabaseSyncLike, maxBytes = Infinity): void {
  const state = getMeta(db, META_KEY.fileRewrite);
  if (state === 'done') return;
  const bytes = fileBytes(db);
  if (bytes > maxBytes) {
    const mb = (n: number): number => Math.round(n / 1_000_000);
    throw new Error(`the file has ${mb(bytes)} MB, and over ${mb(maxBytes)} MB a sleep cleans it`);
  }
  setMeta(db, META_KEY.fileRewrite, 'started');
  const before = rowNumbers(db);
  db.exec('VACUUM');
  // SQLite may number the rows anew, and the part-word index finds its text by that number. A rewrite
  // that was stopped may have left them so.
  const moved = state?.startsWith('started') || rowNumbers(db) !== before;
  if (moved && isFtsAvailable(db)) rebuildTrigramIndex(db);
  // A removal that landed meanwhile has marked the file again, and that mark stays.
  db.prepare(`UPDATE meta SET value = 'done' WHERE key = ? AND value = 'started'`).run(
    META_KEY.fileRewrite,
  );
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
