import { generateId } from '../base/memory/entry.js';
import type { DatabaseSyncLike } from './sqlite.js';
import { cachedStatement } from './statement-cache.js';

/** The start of each mark's meta key; the row's id follows. */
export const MIRROR_DUE = 'mirror_due:';

/** Marks the rows' mirrors due inside the caller's transaction, under a fresh token, so a
 * rewrite that read an older token leaves the mark for the next one. */
export function markMirrorsDue(db: DatabaseSyncLike, ids: readonly string[]): void {
  if (ids.length === 0) return;
  cachedStatement(
    db,
    `INSERT INTO meta (key, value) SELECT ? || value, ? FROM json_each(?) WHERE true
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(MIRROR_DUE, generateId('due'), JSON.stringify(ids));
}
