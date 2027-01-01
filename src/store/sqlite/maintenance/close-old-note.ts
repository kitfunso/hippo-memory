// A sleep's close of an older note: checked again under the write lock, with the log row its undo reads.

import { REFINED_TAG, type MemoryEntry } from '../../../base/memory/entry.js';
import { canAutoDelete } from '../../../base/memory/keep-rules.js';
import type { NoteClose } from '../../../base/ports/store.js';
import { mayClose } from '../../../base/scope/may-close.js';
import { withWriteScope, type DatabaseSyncLike as Db } from '../../../db/index.js';
import { markMirrorsDue } from '../../../db/due-mirrors.js';
import { memoriesBackingAmong } from '../entries/delete-and-batch.js';
import { readEntriesByIds } from '../entries/entry-reads.js';
import { supersedeInTx } from '../entries/entry-writes.js';
import { cutFromMerges } from '../entries/merge-sources.js';
import { deferDueMirrors } from '../folder-files/due-mirrors.js';
import type { StoreFiles } from '../runtime/open.js';

const CLOSED_BEFORE = `SELECT 1 FROM audit_log
 WHERE tenant_id = ? AND op = 'supersede' AND target_id = ? AND metadata_json ->> 'newId' = ?`;

// Sleep's own check keeps a refined paragraph whole when a source of it is gone, so it is left to that.
const mayCut = (db: Db, row: MemoryEntry): boolean =>
  canAutoDelete(row) &&
  !row.tags.includes(REFINED_TAG) &&
  memoriesBackingAmong(db, [row.id]).size === 0;

/** Closes `oldId` for `newId` in one transaction; false, with nothing changed, when a text moved on,
 * the pair may not close, an object rests on the old note, or the pair was closed once before. */
export function closeOldNote(db: Db, files: StoreFiles, close: NoteClose): boolean {
  const { tenantId, actor, oldId, newId, oldText, newText, alongside } = close;
  const closed = withWriteScope(db, 'close_old_note', () => {
    const rows = readEntriesByIds(db, [oldId, newId], tenantId);
    const old = rows.get(oldId);
    const next = rows.get(newId);
    // A note that changed while the model answered is not the one it named.
    if (!old || !next || old.content !== oldText || next.content !== newText) return false;
    if (!mayClose(old, next) || memoriesBackingAmong(db, [oldId]).size > 0) return false;
    // A pair a person opened again stays open.
    if (db.prepare(CLOSED_BEFORE).get(tenantId, oldId, newId) !== undefined) return false;
    if (!supersedeInTx(db, { tenantId, id: oldId, newId, actor, by: 'small-model' })) return false;
    // A merged row quotes its sources, so recall would still show the closed text.
    const leaving = {
      tenantId,
      actor,
      ids: [oldId],
      unasked: true,
      alongside,
    };
    cutFromMerges(db, leaving, (row) => mayCut(db, row));
    // A store rebuilt from its files must not bring the old text back as current.
    markMirrorsDue(db, [oldId]);
    return true;
  });
  if (closed) deferDueMirrors(files);
  return closed;
}
