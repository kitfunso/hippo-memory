// Takes an imported agent note, or a pulled copy of a removed shared memory, out of recall on the
// caller's transaction; the note sync, sync down and the project repair use it.
import { appendAuditEvents } from '../audit/audit.js';
import type { StoreModel } from '../runtime/open.js';
import { SYNC_ACTOR } from '../../../base/memory/agent-memory-tools.js';
import type { DatabaseSyncLike } from '../../../db/index.js';
import { moveToDormantInTx } from '../dormant/move-to-dormant.js';
import { calculateStrength } from '../../../base/memory/strength.js';
import type { MemoryEntry } from '../../../base/memory/entry.js';
import { deleteEntryRowInTx, setEntryTagsInTx } from './entry-writes.js';
import { memoriesBackingAmong } from './delete-and-batch.js';
import type { SetAsideResult, SetAsideWhy } from '../../../base/ports/store/project-tags.js';
import { handleNow } from '../runtime/handle-clock.js';

export interface SetAsideRowOptions {
  readonly tag: string;
  readonly row: MemoryEntry;
  readonly why: SetAsideWhy;
  readonly rules: StoreModel;
}

/** Design 6's set-aside on the caller's transaction: a pinned row, or one an object links to, only
 * loses the tag; any other goes dormant, restorable. */
export function setAsideRow(
  db: DatabaseSyncLike,
  { tag, row, why, rules }: SetAsideRowOptions,
): SetAsideResult {
  const untagged: MemoryEntry = { ...row, tags: row.tags.filter((t) => t !== tag) };
  const audit = (metadata: Record<string, string | boolean>): void =>
    appendAuditEvents(db, [
      {
        tenantId: row.tenantId,
        actor: SYNC_ACTOR,
        op: 'agent_memory_set_aside',
        targetId: row.id,
        metadata,
      },
    ]);
  // Deleting a row an object links to nulls the link, which no restore repairs.
  if (row.pinned || memoriesBackingAmong(db, [row.id]).has(row.id)) {
    setEntryTagsInTx(db, untagged);
    audit({ why, untagged: true });
    return { kind: 'untagged', entry: untagged };
  }
  const now = handleNow(db);
  const move = {
    entry: untagged,
    strength: calculateStrength(row, now, rules.strength),
    reason: 'source-deleted',
    dormantAt: now.toISOString(),
  } as const;
  const line = { op: 'agent_memory_set_aside', actor: SYNC_ACTOR, detail: { why } } as const;
  // Sleep's dormant move skips kept rows, so the row is deleted here without its filter.
  moveToDormantInTx(db, [move], line, () => {
    deleteEntryRowInTx(db, row, SYNC_ACTOR);
    return true;
  });
  return { kind: 'dormant', id: row.id };
}
