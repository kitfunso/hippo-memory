// What a removed or cut text of an older hippo leaves in a store's file, and the end of it. Only
// `hippo sleep` runs the two mends, since each can hold the write lock longer than a hook waits.
import { TARGET_HOLD_MS } from '../base/util/write-budget.js';
import { markZeroBytes } from '../base/util/zero-byte.js';
import { withWriteScope } from './busy.js';
import { rebuildTrigramIndex } from './fts-index.js';
import { getMeta, isFtsAvailable, META_KEY, setMeta } from './meta.js';
import type { DatabaseSyncLike } from './sqlite.js';

const textOf = (hex: string): string | null =>
  hex === '' ? null : markZeroBytes(Buffer.from(hex, 'hex').toString('utf8'));

/** Shows the whole of each note an older hippo stored with a zero byte in it: a read stops there,
 * and the next save of the row would have dropped the rest. */
export function mendZeroBytes(db: DatabaseSyncLike): void {
  const cut = (['content', 'lead_in', 'scope'] as const).map((col) => `instr(${col}, char(0)) > 0`);
  // SAFETY: hex() answers text, and '' for null.
  const rows = db
    .prepare(
      `SELECT id, hex(content) AS content, hex(lead_in) AS leadIn, hex(scope) AS scope FROM memories ` +
        `WHERE ${cut.join(' OR ')}`,
    )
    .all() as Array<Record<'id' | 'content' | 'leadIn' | 'scope', string>>;
  if (rows.length === 0) return;
  withWriteScope(db, 'mend_zero_bytes', () => {
    const save = db.prepare('UPDATE memories SET content = ?, lead_in = ?, scope = ? WHERE id = ?');
    for (const row of rows) {
      save.run(textOf(row.content), textOf(row.leadIn), textOf(row.scope), row.id);
    }
  });
}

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
