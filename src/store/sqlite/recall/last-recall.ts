// hippo.db's LastRecall group: the last recall sits in its meta table, and a traced outcome links
// on the outcome's own handle.
import { closeHippoDb, type DatabaseSyncLike, withWriteScope } from '../../../db/index.js';
import { appendAuditEvents } from '../audit/audit.js';
import {
  strengthenRetrieved,
  strengthenRetrievedInOwnTx,
  writeOutcome,
} from '../entries/entry-writes.js';
import { localGoalRecallRows, writeGoalRecallLog } from '../sessions/goals.js';
import { saveIndex } from '../entries/index-and-stats.js';
import { readLastRecall } from '../folder-files/mirrors.js';
import type { Handles, StoreFiles, StoreModel } from '../runtime/open.js';
import type { EntryTarget, OutcomeWrite } from '../../../base/ports/store/entry-writes.js';
import { answered, bound } from '../runtime/bound.js';
import { openStore } from '../runtime/handles.js';
import { bindHandleClock } from '../runtime/handle-clock.js';
import type { LastRecall, RecallWrites } from '../../../base/ports/store.js';
import type { LastRecallPick } from '../../../base/ports/store/recall-writes.js';
import { lastTraceOfSession, recordTraceOutcome, writeRecallTrace } from './recall-trace.js';

/** What a finished recall wrote after its audit rows: the trace's id, null when none was asked
 * or its write failed, and the ids strengthened. */
interface RecallFinish {
  readonly traceId: number | null;
  readonly strengthened: ReadonlySet<string>;
}

/** sqliteStore's finishRecall, for the synchronous recall that cannot await the port. */
export function finishRecall(
  db: DatabaseSyncLike,
  rules: StoreModel,
  writes: RecallWrites,
): RecallFinish {
  const traceAndStrengthen = (): RecallFinish => ({
    traceId: writes.trace ? writeRecallTrace(db, writes.trace) : null,
    strengthened: writes.strengthen
      ? strengthenRetrievedInOwnTx(db, writes.strengthen.ids, writes.strengthen.opts, rules)
      : new Set<string>(),
  });
  // Alone, the fail-soft trace and strengthen keep their own scopes so a busy lock loses them,
  // never the read.
  if (writes.goalLog.length === 0 && writes.audit.length === 0) return traceAndStrengthen();
  // Inside this scope both run as savepoints, so one recall commits once and a failed trace or
  // strengthen still unwinds alone.
  return withWriteScope(db, 'finish_recall', () => {
    writeGoalRecallLog(db, localGoalRecallRows(db, writes.goalLog));
    appendAuditEvents(db, writes.audit);
    return traceAndStrengthen();
  });
}

/** The caller's newest recall with its trace. The store-wide marker may name another window's
 * recall, so it answers only for a session with no trace. */
function lastRecallOf(db: DatabaseSyncLike, tenantId: string, sessionId: string | undefined) {
  const own = sessionId ? lastTraceOfSession(db, tenantId, sessionId) : null;
  if (own) return own;
  const { last_retrieval_ids: ids, last_trace_id: trace } = readLastRecall(db);
  return { ids, traceId: trace === null ? null : Number(trace) };
}

/** The outcome for the last recall's ids, linked to its trace; `[]` when no recall has run. */
function applyOutcomeToLast(
  db: DatabaseSyncLike,
  files: StoreFiles,
  target: EntryTarget,
  good: boolean,
  { sessionId, globalRoot }: LastRecallPick = {},
): string[] {
  const { ids, traceId } = lastRecallOf(db, target.tenantId, sessionId);
  if (ids.length === 0) return [];
  const here = writeOutcome(db, files, { ...target, ids, good });
  const rest = ids.filter((id) => !here.includes(id));
  const there =
    globalRoot === undefined || rest.length === 0
      ? []
      : writeOutcomeUnder(globalRoot, files, { ...target, ids: rest, good });
  const memoryIds = [...here, ...there];
  // After the commits and only for the ids applied, so a rolled-back outcome leaves no link.
  if (traceId !== null && memoryIds.length > 0) {
    const outcome = good ? 'positive' : 'negative';
    recordTraceOutcome(db, { traceId, tenantId: target.tenantId, outcome, memoryIds });
  }
  return memoryIds;
}

function writeOutcomeUnder(root: string, files: StoreFiles, outcome: OutcomeWrite): string[] {
  const db = bindHandleClock(files.opens.grant.open(root), files.clock);
  try {
    return writeOutcome(db, { ...files, hippoRoot: root }, outcome);
  } finally {
    closeHippoDb(db);
  }
}

export function sqliteLastRecall({ on, files }: Handles): LastRecall {
  return {
    ...bound<Pick<LastRecall, 'applyOutcomeToLast'>>(
      on,
      { applyOutcomeToLast: (db, ...args) => applyOutcomeToLast(db, files, ...args) },
      openStore,
    ),
    finishRecall: (writes, globalRoot) =>
      answered(() => {
        const { ids, opts } = writes.strengthen;
        const { traceId, strengthened } = on((db) => finishRecall(db, files, writes));
        if (globalRoot !== undefined) {
          strengthenRetrieved(
            globalRoot,
            ids.filter((id) => !strengthened.has(id)),
            opts,
            files,
            files.opens.grant,
          );
        }
        // One write for both keys, so an outcome never pairs these ids with an older trace; a lost
        // trace saves null.
        const index = {
          last_retrieval_ids: [...ids],
          last_trace_id: traceId === null ? null : String(traceId),
        };
        on((db) => saveIndex(db, index), openStore);
        return traceId;
      }),
  };
}
