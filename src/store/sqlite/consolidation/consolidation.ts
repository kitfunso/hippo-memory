// hippo.db's Consolidation group: sleep's reads and writes, each a body on one short-lived handle.
import type { MemoryEntry } from '../../../base/memory/entry.js';
import {
  type DatabaseSyncLike,
  withWriteScope,
  getMeta,
  setMeta,
  SLEEP_DB_WAIT_MS,
} from '../../../db/index.js';
import { kindIn, liveIn, notSupersededIn } from '../../../db/sql-predicates.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { rejectedValues } from '../review/rejection.js';
import { ftsDrift } from '../entries/entry-row.js';
import { ALL_TENANTS } from '../../../base/util/tenant.js';
import { WRITE_BUDGET } from '../../../base/util/write-budget.js';
import {
  planHalfLifeMoves,
  type HalfLifeMove,
  type HalfLifeOutcome,
  type HalfLifeRow,
  type HalfLifeRows,
} from '../../../base/memory/half-life-plan.js';
import {
  PAIR_LABELS,
  type Consolidation,
  type SleepBegin,
  type SleepCommit,
  type SleepCommitted,
  type SleepStart,
  type SmallModelMark,
  type SortedPair,
} from '../../../base/ports/store/consolidation.js';
import { appendAuditEvents } from '../audit/audit.js';
import { removeUserMessageMirrors } from '../folder-files/mirrors.js';
import { writeBestEffort } from '../../../db/held-writes.js';
import {
  conflictResolveAudits,
  resolvedConflicts,
  replaceDetectedConflicts,
} from '../review/conflicts.js';
import { iterateEveryTenantEntries, listEntryIdsPage } from '../entries/entry-reads.js';
import { iterateRowsWithObjects, listDuplicateCandidates } from './sleep-scans.js';
import { setHalfLives } from '../entries/entry-writes.js';
import { type Handles, type StoreFiles, waitingOpener } from '../runtime/open.js';
import { halfLifeAuditRows, recordedHalfLifeBase } from '../../rules/half-life.js';
import { commitInChunks } from '../entries/delete-and-batch.js';
import { expireDormantBefore } from '../dormant/dormant.js';
import { listPendingExtractionTenants, markPendingProcessedUpTo } from '../graph/graph-queue.js';
import {
  appendConsolidationRun,
  incrementSleepCount,
  readSleepHistory,
} from '../entries/index-and-stats.js';
import { listUntracedSessions } from '../sessions/sessions.js';
import {
  saveStoredParticles,
  storedParticleIds,
  storedParticlesByRecall,
} from '../vectors/vector-index.js';
import { openStore } from '../runtime/handles.js';
import { bound, type Bodies } from '../runtime/bound.js';
import { rethrowInPortTerms } from '../runtime/port-errors.js';
import {
  auditRows,
  dirtySummaries,
  listL2SummariesPage,
  settleSummary,
} from './consolidation-summaries.js';
import { emptyWal, REWRITE_NOW_MAX_BYTES, rewriteFileIfDue } from '../../../db/old-text.js';
import { META_KEY } from '../../../db/meta.js';
import { noteRebuildFailures } from './rebuild-holds.js';
import { emptyExtractions, noteEmptyExtractions } from './empty-extractions.js';
import { sleepClaim } from './sleep-lock.js';
import { mergeFtsIndex } from '../../../db/fts-index.js';

// A half-life move reads, writes, audits and records its base on one handle, so it commits whole or
// not at all.
function listHalfLifeRows(db: DatabaseSyncLike, from: number, typedPending: boolean): HalfLifeRows {
  return {
    from,
    typedPending,
    conflictAudits: typedPending ? conflictResolveAudits(db) : [],
    resolvedConflicts: typedPending ? resolvedConflicts(db) : [],
    rows: typedPending ? iterateRowsWithObjects(db) : withoutObjects(iterateEveryTenantEntries(db)),
  };
}

function* withoutObjects(entries: Iterable<MemoryEntry>): Generator<HalfLifeRow> {
  for (const entry of entries) yield { entry, object: null };
}

/** Writes the move, then its audit rows one statement each. */
function writeMove(db: DatabaseSyncLike, move: HalfLifeMove, actor: string): void {
  setHalfLives(
    db,
    move.entries.map((e) => ({ id: e.id, halfLifeDays: e.halfLifeDays })),
  );
  for (const row of halfLifeAuditRows(move, actor)) appendAuditEvents(db, [row]);
}

/** Moves the store's half-lives to base `to` as planned from the rows read here, then records
 * the base. `outcome` is null when no move is due; a dry run plans and writes nothing. */
function moveHalfLives(
  db: DatabaseSyncLike,
  to: number,
  opts: { dryRun: boolean; actor: string },
): { from: number; outcome: HalfLifeOutcome | null } {
  const run = () => {
    const from = recordedHalfLifeBase(getMeta(db, META_KEY.halfLifeBase, ''));
    const typedPending = getMeta(db, META_KEY.typedHalfLife, '') === '';
    if (!(Number.isFinite(to) && to > 0) || (from === to && !typedPending)) {
      return { from, outcome: null };
    }
    const { moves, outcome } = planHalfLifeMoves(listHalfLifeRows(db, from, typedPending), to);
    if (opts.dryRun) return { from, outcome };

    for (const move of moves) writeMove(db, move, opts.actor);
    setMeta(db, META_KEY.halfLifeBase, String(to));
    setMeta(db, META_KEY.typedHalfLife, '1');
    return { from, outcome };
  };
  // Plan, write, audit and record the base under one write lock, so a concurrent write or sleep
  // cannot interleave.
  return opts.dryRun ? run() : withWriteScope(db, 'migrate_half_life', run);
}

function begin(db: DatabaseSyncLike, to: number, opts: SleepBegin): SleepStart {
  const { from, outcome } = moveHalfLives(db, to, opts);
  const fts = ftsDrift(db, !opts.dryRun);
  const sessions = opts.traces
    ? listUntracedSessions(db, opts.traces.tenantId, opts.traces.sinceMs)
    : [];
  return { from, outcome, fts, ...readSleepHistory(db), sessions };
}

// The wait is sleep's own, not a server request's 250 ms.
const sleepOpener = waitingOpener(SLEEP_DB_WAIT_MS);
const sleepStoreOpener = waitingOpener(SLEEP_DB_WAIT_MS, openStore);

async function commitSleep(
  db: DatabaseSyncLike,
  files: StoreFiles,
  commit: SleepCommit,
): Promise<SleepCommitted> {
  const budget = { ...WRITE_BUDGET, holdMs: commit.holdMs };
  const { flush, expireBefore, dryRun } = commit;
  const removedIds = flush
    ? await commitInChunks(db, files, flush.components, { snapshot: flush.snapshot, budget })
    : [];
  const expired =
    expireBefore === null ? 0 : await expireDormantBefore(db, expireBefore, { dryRun, budget });
  return { removedIds, expired };
}

/** The chunked writes keep their handle until their Promise settles; a commit with nothing to
 * write opens none, and one that only expires opens a bare handle, so a dry run sets up no
 * mirror folder. */
function chunkedCommit({ onAsync }: Handles): Consolidation['commit'] {
  return (commit) => {
    const flush = commit.flush && commit.flush.components.length > 0 ? commit.flush : null;
    if (!flush && commit.expireBefore === null) {
      return Promise.resolve({ removedIds: [], expired: 0 });
    }
    const opener = flush ? sleepStoreOpener : sleepOpener;
    return onAsync((db, files) => commitSleep(db, files, { ...commit, flush }), opener).catch(
      rethrowInPortTerms,
    );
  };
}

function mergeSearchIndex({ onAsync }: Handles): Consolidation['mergeSearchIndex'] {
  return ({ rewriteFile = false } = {}) =>
    onAsync(async (db) => {
      const writes = await mergeFtsIndex(db, WRITE_BUDGET);
      try {
        if (rewriteFile === 'small') {
          rewriteFileIfDue(db, REWRITE_NOW_MAX_BYTES);
        } else if (rewriteFile) {
          writeBestEffort(
            'file without old text',
            () => rewriteFileIfDue(db),
            'the next sleep that you run tries again',
          );
        }
      } finally {
        emptyWal(db);
      }
      return writes;
    }, sleepOpener).catch(rethrowInPortTerms);
}

type StoreBodies =
  | 'begin'
  | 'entryIdsPage'
  | 'duplicateCandidates'
  | 'dirtySummaries'
  | 'unprofiledTopicSummaries';

const storeBodies: Bodies<Pick<Consolidation, StoreBodies | 'settleSummary'>> = {
  begin,
  entryIdsPage: (db, page) => listEntryIdsPage(db, ALL_TENANTS, page),
  duplicateCandidates: listDuplicateCandidates,
  dirtySummaries,
  unprofiledTopicSummaries: listL2SummariesPage,
  settleSummary,
};

function recordSleepBody(files: StoreFiles): Bodies<Pick<Consolidation, 'recordSleep'>> {
  return {
    recordSleep: (db, { conflicts, at, decayed, merged, removed }) => {
      const opened = replaceDetectedConflicts(db, files, conflicts, at);
      appendConsolidationRun(db, files, { timestamp: at, decayed, merged, removed });
      incrementSleepCount(db);
      writeBestEffort('message mirrors', () => removeUserMessageMirrors(files.hippoRoot, db));
      return opened;
    },
  };
}

// One `meta` row for each small-model step's mark, and one for each pair a model sorted.
const STEP_MARK_KEY = 'small_model_mark:';
const PAIR_KEY = 'small_model_pair:';
// The first key past every pair key, as ';' follows ':'.
const PAIR_END = 'small_model_pair;';

// CASE keeps json_extract off a value that is not JSON.
const jsonField = (value: string, name: string): string =>
  `CASE WHEN json_valid(${value}) THEN json_extract(${value}, '$.${name}') END`;

const STEP_MARK_SQL = `SELECT ${jsonField('value', 'created')} AS created,
       ${jsonField('value', 'id')} AS id, ${jsonField('value', 'failures')} AS failures
  FROM meta
 WHERE key = ?`;

function smallModelMark(db: DatabaseSyncLike, step: string): SmallModelMark | null {
  // SAFETY: only noteSortedPairs writes this key, with a whole SmallModelMark.
  const row = cachedStatement(db, STEP_MARK_SQL).get(`${STEP_MARK_KEY}${step}`) as
    | SmallModelMark
    | undefined;
  return row ? { created: row.created, id: row.id, failures: row.failures } : null;
}

// CROSS JOIN keeps the pair rows as the driving side.
const PAIRS_SQL = `SELECT substr(p.key, ${PAIR_KEY.length + 1}) AS pair,
       o.id AS older, n.id AS newer,
       ${jsonField('p.value', 'label')} AS label, ${jsonField('p.value', 'at')} AS at
  FROM meta p
 CROSS JOIN memories o ON o.id = ${jsonField('p.value', 'older')}
 CROSS JOIN memories n ON n.id = ${jsonField('p.value', 'newer')}
 WHERE p.key > ? AND p.key < '${PAIR_END}' AND ${liveIn('o.')} AND ${liveIn('n.')}
 ORDER BY p.key
 LIMIT ?`;

function sortedPairs(
  db: DatabaseSyncLike,
  page: { readonly limit: number; readonly after?: string },
): Awaited<ReturnType<NonNullable<Consolidation['sortedPairs']>>> {
  // SAFETY: the SQL names these five columns, and only noteSortedPairs writes the rows.
  const rows = cachedStatement(db, PAIRS_SQL).all(
    `${PAIR_KEY}${page.after ?? ''}`,
    page.limit + 1,
  ) as Array<{ pair: string; older: string; newer: string; label: string; at: string }>;
  const kept = rows.slice(0, page.limit);
  const pairs = kept.flatMap(({ older, newer, label, at }): SortedPair[] => {
    const known = PAIR_LABELS.find((l) => l === label);
    return known ? [{ older, newer, label: known, at }] : [];
  });
  return { pairs, next: rows.length > page.limit ? (kept.at(-1)?.pair ?? null) : null };
}

// A pair stays only while both notes are stored, not archived and not replaced.
const SWEEP_PAIRS_SQL = `DELETE FROM meta
 WHERE key > '${PAIR_KEY}' AND key < '${PAIR_END}'
   AND (SELECT COUNT(*) FROM memories m
         WHERE m.id IN (${jsonField('meta.value', 'older')}, ${jsonField('meta.value', 'newer')})
           AND ${kindIn('m.')} != 'archived' AND ${notSupersededIn('m.')}) < 2`;

function noteSortedPairs(
  db: DatabaseSyncLike,
  { step, mark, pairs }: Parameters<NonNullable<Consolidation['noteSortedPairs']>>[0],
): void {
  withWriteScope(db, 'small_model_pairs', () => {
    for (const { older, newer, label, at } of pairs) {
      const both = older < newer ? `${older}:${newer}` : `${newer}:${older}`;
      setMeta(db, `${PAIR_KEY}${both}`, JSON.stringify({ older, newer, label, at }));
    }
    cachedStatement(db, SWEEP_PAIRS_SQL).run();
    setMeta(db, `${STEP_MARK_KEY}${step}`, JSON.stringify(mark));
  });
}

type BareBodies =
  | 'rejected'
  | 'particleIds'
  | 'particlesByRecall'
  | 'saveParticles'
  | 'auditEachRow'
  | 'noteRebuildFailures'
  | 'emptyExtractions'
  | 'noteEmptyExtractions'
  | 'smallModelMark'
  | 'sortedPairs'
  | 'noteSortedPairs'
  | 'dirtyGraphTenants';

const bareBodies: Bodies<Pick<Consolidation, BareBodies | 'markGraphDrained'>> = {
  rejected: (db, tenantId, digests) => {
    const found = rejectedValues(db, tenantId, digests);
    return [...new Set(digests)].flatMap((digest) => found.get(digest) ?? []);
  },
  particleIds: storedParticleIds,
  particlesByRecall: storedParticlesByRecall,
  saveParticles: saveStoredParticles,
  auditEachRow: auditRows,
  noteRebuildFailures,
  emptyExtractions,
  noteEmptyExtractions,
  smallModelMark,
  sortedPairs,
  noteSortedPairs,
  dirtyGraphTenants: listPendingExtractionTenants,
  markGraphDrained: markPendingProcessedUpTo,
};

/** Sleep's store work on its hippo.db, each call on its own short-lived handle. */
export function sqliteConsolidation(handles: Handles): Consolidation {
  const { on, files } = handles;
  return {
    ...bound(on, storeBodies, openStore),
    ...bound(on, recordSleepBody(files), openStore),
    ...bound(on, bareBodies),
    commit: chunkedCommit(handles),
    mergeSearchIndex: mergeSearchIndex(handles),
    ...sleepClaim(files.hippoRoot),
  };
}
