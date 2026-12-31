// The one way a live memory goes to dormant storage: its snapshot, its delete and its audit row.
import type { DatabaseSyncLike } from '../../../db/index.js';
import type { AuditOp } from '../../../base/records/audit-ops.js';
import type { DormantMove } from '../../../base/ports/store/consolidation.js';
import { appendAuditEvents } from '../audit/audit.js';
import { insertDormantRow } from './dormant-rows.js';

/** The audit row of a move to dormant storage. Its metadata is the move's `reason`, then `detail`,
 * whose own `reason` wins. */
export interface DormantLine {
  readonly op: AuditOp;
  readonly actor: string;
  readonly detail?: Readonly<Record<string, string>>;
}

/** Moves memories to dormant storage on the caller's transaction. `remove` deletes their rows;
 * when it returns true each gets a snapshot and one audit row, else nothing is stored or logged. */
export function moveToDormantInTx(
  db: DatabaseSyncLike,
  moves: readonly DormantMove[],
  line: DormantLine,
  remove: () => boolean,
): boolean {
  if (!remove()) return false;
  for (const move of moves) insertDormantRow(db, move);
  appendAuditEvents(
    db,
    moves.map(({ entry, reason }) => ({
      tenantId: entry.tenantId,
      actor: line.actor,
      op: line.op,
      targetId: entry.id,
      metadata: { reason, ...line.detail },
    })),
  );
  return true;
}
