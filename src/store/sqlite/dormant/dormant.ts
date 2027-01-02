// hippo.db's Dormant group: the memories sleep set aside, listed, restored or forgotten for good.
import { markForgotten } from '../review/forgotten.js';
import { withWriteScope, withWriteScopeOr, type DatabaseSyncLike } from '../../../db/index.js';
import type { Handles, StoreFiles } from '../runtime/open.js';
import { touchableScopeSql } from '../runtime/rule-sql.js';
import type { WriteBudget } from '../../../base/util/write-budget.js';
import { RejectedValueError } from '../../../base/errors/api-errors.js';
import { reviveDormant } from '../../../base/memory/dormant-revival.js';
import { ownScopeTouches } from '../../../base/scope/recall-scope.js';
import { DAY_MS } from '../../../base/util/time.js';
import { appendAuditEvents } from '../audit/audit.js';
import { audit, auditRejectionRefusal } from '../audit/audit-event.js';
import { entryIdTaken } from '../entries/entry-reads.js';
import { writeEntryDbOnly, writeEntryMirrors } from '../entries/entry-writes.js';
import { stampOriginProject } from '../entries/entry-row.js';
import type {
  DormantRestoreOutcome,
  Dormant,
  DormantRestoreRequest,
} from '../../../base/ports/store/dormant.js';
import type { RemovedRows } from '../../../base/ports/store/entry-writes.js';
import { updateStatsUnlessBusy } from '../entries/index-and-stats.js';
import { removeDerivedRows } from '../entries/merge-sources.js';
import { deferDueMirrors } from '../folder-files/due-mirrors.js';
import { openStore } from '../runtime/handles.js';
import { bound, type Bodies } from '../runtime/bound.js';
import {
  deleteDormantRow,
  dormantSnapshotsByIds,
  hasDormantRow,
  listDormantRows,
  readDormantSnapshot,
} from './dormant-rows.js';
import type { DormantSnapshot } from '../../../base/ports/store/types.js';
import { cachedStatement } from '../../../db/statement-cache.js';

/** Dormant memories: what sleep does with a faded memory instead of deleting it (config
 * `dormant.enabled`; `retentionDays` bounds how long one is kept). Content stays in
 * `dormant_memories` (schema v44) and the `memories` row goes, so every reader of `memories`
 * stops seeing it, as if deleted. Not the raw archive (`raw_archive`, `archiveRawMemory`), which
 * keeps metadata only. db-taking helpers leave the handle and transaction to the caller. */

// SAFETY: every read cast to this row selects all its keys; scripts/checks/check-row-casts.mjs proves it.
interface DormantKey {
  readonly tenantId: string;
  readonly id: string;
}

function expiredDormantKeys(db: DatabaseSyncLike, cutoffIso: string): DormantKey[] {
  const sql = `SELECT tenant_id AS tenantId, id FROM dormant_memories WHERE dormant_at < ?`;
  return cachedStatement(db, sql).all(cutoffIso) as DormantKey[];
}

function deleteExpiredDormantRow(db: DatabaseSyncLike, key: DormantKey, cutoffIso: string): number {
  const sql = `DELETE FROM dormant_memories WHERE tenant_id = ? AND id = ? AND dormant_at < ?`;
  return Number(cachedStatement(db, sql).run(key.tenantId, key.id, cutoffIso).changes ?? 0);
}

/** Deletes `keys` in transactions of about `budget.holdMs`, letting other writers in between;
 * returns how many went. */
async function expireInChunks(
  db: DatabaseSyncLike,
  keys: readonly DormantKey[],
  cutoffIso: string,
  budget: WriteBudget,
): Promise<number> {
  let gone = 0;
  let next = 0;
  let committedAt = 0;
  while (next < keys.length) {
    if (next > 0) await budget.pause(committedAt);
    withWriteScope(db, 'expire_dormant_chunk', () => {
      const begunAt = budget.clock();
      do gone += deleteExpiredDormantRow(db, keys[next++], cutoffIso);
      while (next < keys.length && budget.clock() - begunAt < budget.holdMs);
    });
    committedAt = budget.clock();
  }
  return gone;
}

/** Deletes for good every memory that went dormant before `cutoffIso`, on one handle; returns
 * how many went, or under `dryRun` how many would. */
export async function expireDormantBefore(
  db: DatabaseSyncLike,
  cutoffIso: string,
  opts: { dryRun: boolean; budget: WriteBudget },
): Promise<number> {
  // The keys come from a read, so a run with nothing to expire never takes the write lock.
  const keys = expiredDormantKeys(db, cutoffIso);
  return opts.dryRun ? keys.length : await expireInChunks(db, keys, cutoffIso, opts.budget);
}

/** One restore as the store applies it: the caller's request with its tenant. */
type DormantRestore = DormantRestoreRequest & { readonly tenantId: string };

function auditDormantRestore(
  db: DatabaseSyncLike,
  restore: DormantRestore,
  snapshot: DormantSnapshot,
  now: Date,
): void {
  appendAuditEvents(db, [
    {
      tenantId: restore.tenantId,
      actor: restore.actor,
      op: 'dormant_restore',
      targetId: restore.id,
      metadata: {
        reason: snapshot.reason,
        strengthAtDormancy: snapshot.strength,
        dormantAt: snapshot.dormantAt,
        daysDormant: Math.max(0, (now.getTime() - Date.parse(snapshot.dormantAt)) / DAY_MS),
      },
    },
  ]);
}

function restoreInWriteScope(
  db: DatabaseSyncLike,
  files: StoreFiles,
  restore: DormantRestore,
): DormantRestoreOutcome {
  return withWriteScopeOr<DormantRestoreOutcome, DormantRestoreOutcome>(
    db,
    'restore_dormant',
    (rollback) => {
      const snapshot = readDormantSnapshot(db, restore.tenantId, restore.id);
      if (!snapshot || !ownScopeTouches(restore.ownScope, snapshot.entry.scope ?? null)) {
        return rollback({ status: 'missing' });
      }
      if (entryIdTaken(db, restore.id)) return rollback({ status: 'active' });
      const now = files.clock();
      const revived = stampOriginProject(files, reviveDormant(snapshot, now, restore.revival));
      // A link to a forgotten successor would keep the restored row out of recall for good.
      const orphan = revived.supersededBy && !entryIdTaken(db, revived.supersededBy);
      const entry = orphan ? { ...revived, supersededBy: null } : revived;
      writeEntryDbOnly(db, entry, { actor: restore.actor });
      deleteDormantRow(db, restore.tenantId, restore.id);
      // A restore is a labelled "forgot it, then needed it" event, the signal a learned lifecycle
      // trains on. Same write scope as the restore, so the label exists exactly when the restore
      // does.
      auditDormantRestore(db, restore, snapshot, now);
      return { status: 'restored', entry };
    },
  );
}

/** Brings one dormant memory back on a single handle: the live row, the dormant delete and the
 * audit row commit together, then its mirrors are written. */
function restoreDormantMemory(
  db: DatabaseSyncLike,
  files: StoreFiles,
  tenantId: string,
  request: DormantRestoreRequest,
): DormantRestoreOutcome {
  const restore: DormantRestore = { ...request, tenantId };
  let outcome: DormantRestoreOutcome;
  try {
    outcome = restoreInWriteScope(db, files, restore);
  } catch (error) {
    // Written after the rollback, so the refusal row outlives it.
    if (error instanceof RejectedValueError) auditRejectionRefusal(db, error, restore.actor);
    throw error;
  }
  if (outcome.status === 'restored') writeEntryMirrors(db, files.hippoRoot, outcome.entry);
  return outcome;
}

/** One permanent delete of a dormant memory. */
interface DormantForget {
  readonly tenantId: string;
  readonly id: string;
  /** Who forgets, for the audit row. */
  readonly actor: string;
  /** The caller's personal scope: another person's row reads as missing. */
  readonly ownScope: string | null;
  /** Set when a person named the row, so its words leave marks. */
  readonly named: true | undefined;
}

/** Deletes a tenant's dormant memory for good and writes its `forget` audit row, on a single
 * handle; null when it holds none in reach. */
function forgetDormantMemory(db: DatabaseSyncLike, forget: DormantForget): RemovedRows | null {
  const { tenantId, id, actor, ownScope, named } = forget;
  return withWriteScope(db, 'forget_dormant', () => {
    if (!hasDormantRow(db, tenantId, id, touchableScopeSql('', ownScope))) return null;
    const asleep = [...dormantSnapshotsByIds(db, tenantId, [id]).values()];
    const { removed: alongside } = removeDerivedRows(db, { tenantId, ids: [id], actor, ownScope });
    if (!deleteDormantRow(db, tenantId, id)) return null;
    // Best-effort, like every other forget audit row: the delete stands.
    audit(db, 'forget', { tenantId, actor, targetId: id, metadata: { dormant: true } });
    const whole = asleep.map(({ entry }) => entry);
    const marked = named && whole.some((row) => markForgotten(db, { tenantId, row }));
    return { whole, alongside, ...(marked && { marked }) };
  });
}

function forgetAndCount(
  db: DatabaseSyncLike,
  files: StoreFiles,
  ...[tenantId, ownScope, id, actor, named]: Parameters<NonNullable<Dormant['forgetNaming']>>
): RemovedRows | null {
  const rows = forgetDormantMemory(db, { tenantId, id, actor, ownScope, named });
  if (rows === null) return null;
  deferDueMirrors(files);
  // Counted like every other permanent removal (forget, archiveRaw).
  updateStatsUnlessBusy(db, files, { forgotten: 1 }, `removed ${id}`);
  return rows;
}

// The port names the caller's own scope; the rows take the SQL that admits it.
const dormantReadsBodies: Bodies<Pick<Dormant, 'list'>> = {
  list: (db, tenantId, ownScope, opts) =>
    listDormantRows(db, tenantId, opts, touchableScopeSql('', ownScope)),
};

export function sqliteDormant({ on, files }: Handles): Dormant {
  return {
    ...bound(on, dormantReadsBodies),
    ...bound<Pick<Dormant, 'restore'>>(on, {
      restore: (db, ...args) => restoreDormantMemory(db, files, ...args),
    }),
    ...bound<Pick<Dormant, 'forget' | 'forgetNaming'>>(
      on,
      {
        forget: (db, ...args) => forgetAndCount(db, files, ...args) !== null,
        forgetNaming: (db, ...args) => forgetAndCount(db, files, ...args),
      },
      openStore,
    ),
  };
}
