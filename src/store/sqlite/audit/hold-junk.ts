// The review-mode twin of the automatic delete: the same rows move under their quarantine scope.
import type { DatabaseSyncLike } from '../../../db/index.js';
import { withWriteScope } from '../../../db/index.js';
import { notSupersededIn } from '../../../db/sql-predicates.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { parseMemoryId } from '../../../base/memory/memory-id.js';
import { quarantineScopeFor } from '../../../base/scope/recall-scope.js';
import { chunked } from '../../../base/util/chunked.js';
import { errorFields, errorMessage, log } from '../../../base/util/log.js';
import { recordQuarantine } from '../connectors/quarantine.js';
import { AUTOMATIC_DELETE } from '../entries/delete-and-batch.js';
import { readEntry } from '../entries/entry-reads.js';
import { writeEntryMirrors } from '../entries/entry-writes.js';
import { markSummaryDirtyInTx } from '../entries/summary-dirty.js';
import type { StoreFiles } from '../runtime/open.js';

// SAFETY: every read cast to this row selects HOLD_COLUMNS; scripts/checks/check-row-casts.mjs
// proves it.
interface HoldRow {
  id: string;
  tenant_id: string;
  scope: string | null;
  dag_parent_id: string | null;
}
const HOLD_COLUMNS = 'id, tenant_id, scope, dag_parent_id';

interface Removal {
  readonly id: string;
  readonly reason: string;
}

interface How {
  readonly actor: string;
  readonly dryRun: boolean;
}

/** The rows among `ids` an automatic delete would take, less a person's own, those with a review
 * record and those a review decision made (an edit or merge names the decided row in `parents`). */
function holdable(db: DatabaseSyncLike, ids: readonly string[]): HoldRow[] {
  return cachedStatement(
    db,
    `SELECT ${HOLD_COLUMNS} FROM memories WHERE id IN (SELECT value FROM json_each(?)) AND ` +
      `${AUTOMATIC_DELETE.sql} AND ${notSupersededIn()} AND NOT EXISTS (SELECT 1 FROM memory_quarantine q ` +
      `WHERE q.tenant_id = memories.tenant_id AND q.memory_id = memories.id) AND ` +
      `NOT EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(memories.parents_json) ` +
      `THEN memories.parents_json ELSE '[]' END) p JOIN memory_quarantine d ` +
      `ON d.memory_id = p.value WHERE d.tenant_id = memories.tenant_id AND d.status != 'pending') AND ` +
      `(scope IS NULL OR scope NOT LIKE 'personal:%')`,
  ).all(JSON.stringify(ids), ...AUTOMATIC_DELETE.params) as HoldRow[];
}

function holdRow(db: DatabaseSyncLike, row: HoldRow, reason: string, actor: string): void {
  const { id, tenant_id: tenantId, scope } = row;
  cachedStatement(db, 'UPDATE memories SET scope = ? WHERE id = ? AND tenant_id = ?').run(
    quarantineScopeFor(scope),
    id,
    tenantId,
  );
  const memoryId = parseMemoryId(id);
  recordQuarantine(db, { tenantId, memoryId, originalScope: scope, reason, actor });
  if (row.dag_parent_id) {
    markSummaryDirtyInTx(db, { summaryId: row.dag_parent_id, tenantId, actor });
  }
}

/** After the commit, best effort: the row is hidden whether or not its mirror says so. */
function rewriteMirrors(db: DatabaseSyncLike, files: StoreFiles, rows: readonly HoldRow[]): void {
  for (const { id, tenant_id: tenantId } of rows) {
    try {
      const held = readEntry(db, id, tenantId);
      if (held) writeEntryMirrors(db, files.hippoRoot, held);
    } catch (err) {
      log.error(
        `hold junk: mirror rewrite failed for ${id}: ${errorMessage(err)}`,
        errorFields(err),
      );
    }
  }
}

/** Holds each holdable removal, one record each, a transaction per chunk; a dry run only reads.
 * Returns the held ids in the order of `removals`. */
export function holdJunk(
  db: DatabaseSyncLike,
  files: StoreFiles,
  removals: readonly Removal[],
  { actor, dryRun }: How,
): string[] {
  const held = new Set<string>();
  for (const chunk of chunked(removals)) {
    const reasons = new Map(chunk.map((removal) => [removal.id, removal.reason]));
    const ids = [...reasons.keys()];
    if (dryRun) {
      for (const row of holdable(db, ids)) held.add(row.id);
      continue;
    }
    const rows = withWriteScope(db, 'hold_junk', () => {
      const found = holdable(db, ids);
      for (const row of found) holdRow(db, row, reasons.get(row.id)!, actor);
      return found;
    });
    for (const row of rows) held.add(row.id);
    rewriteMirrors(db, files, rows);
  }
  return removals.filter((removal) => held.delete(removal.id)).map((removal) => removal.id);
}
