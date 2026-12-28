import { COMPACTION_ITEM_MAX_CHARS } from '../../base/util/compaction-items.js';
import { markZeroBytes } from '../../base/util/zero-byte.js';
import type { DatabaseSyncLike } from '../sqlite.js';
import { tableExists } from '../tables.js';
import type { Migration } from './types.js';

const has = (col: string): string => `instr(${col}, char(0)) > 0`;
const mark = (col: string): string => `${col} = hippo_mark_zero_bytes(CAST(${col} AS BLOB))`;

/** An older hippo left a removed note's words in the record of the compaction that made it. Which
 * record is not known, so in a tenant that ever removed a note each finished one keeps only the items
 * too long to have been a note. */
function clearCompactionTexts(db: DatabaseSyncLike): void {
  if (!tableExists(db, 'compactions')) return;
  db.exec(
    `UPDATE compactions SET summary = NULL, items_json = CASE WHEN json_valid(items_json) THEN
       (SELECT json_group_array(value) FROM json_each(items_json)
        WHERE length(value) > ${COMPACTION_ITEM_MAX_CHARS}) END
     WHERE status = 'done' AND tenant_id IN (SELECT tenant_id FROM audit_log
       WHERE op IN ('forget', 'reject_value', 'archive_raw', 'conflict_resolve'))`,
  );
}

// Before any read: some Node versions read a text only up to its first zero byte, so a private scope
// can read as an open one, and the next save of a cut note drops the rest.
export const v71: Migration = {
  version: 71,
  up: (db) => {
    db.function('hippo_mark_zero_bytes', { deterministic: true }, (bytes) =>
      bytes instanceof Uint8Array ? markZeroBytes(Buffer.from(bytes).toString('utf8')) : null,
    );
    const texts = ['content', 'lead_in', 'scope'];
    // A row with no hash is found by its text, so the hash of the cut text goes.
    db.exec(
      `UPDATE memories SET ${texts.map(mark).join(', ')}, duplicate_hash = NULL ` +
        `WHERE ${texts.map(has).join(' OR ')}`,
    );
    // The held row and its review name the same scope, or no answer to the review is taken.
    db.exec(
      `UPDATE memory_quarantine SET ${mark('original_scope')} WHERE ${has('original_scope')}`,
    );
    clearCompactionTexts(db);
  },
};
