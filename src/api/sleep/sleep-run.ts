// The sleep pipeline behind `sleepWholeStore`, with its phase dependencies injectable; kept out of
// the package root.

import { staysForReview } from '../../base/memory/keep-rules.js';
import { auditMemories, type AuditIssue } from '../../base/memory/memory-audit.js';
import { AUTO_SHARE_MIN_SCORE, autoShare } from '../../domain/sharing/share.js';
import { runConsolidation } from '../../domain/consolidate/sleep.js';
import { deduplicateStore } from '../../domain/consolidate/dedupe.js';
import { groupDedupPairs } from '../../base/memory/dedup-pairs.js';
import {
  ambientStateFromTallies,
  foldAmbientRows,
  tallyAmbientEntries,
} from '../../base/memory/ambient.js';
import { extractGraphChunked, type ExtractResult } from '../../domain/graph/extract.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { strengthOf, type Context, type ContextWith, type SleepContext } from '../types.js';
import { auditHoldErrors, auditRemoveErrors } from '../auth/audit.js';
import { globalTargetOf } from '../infra.js';
import { indexInBackground, withDetached } from '../detached.js';
import type { SleepOptions, SleepResult } from './sleep.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { ALL_TENANTS } from '../../base/util/tenant.js';
import { failedUnitOf } from '../../base/errors/failed-unit.js';
import { reportAuditWriteFailure } from '../../base/records/audit-report.js';
import type { SleepGroup, StoreWith } from '../../base/ports/store.js';
import type { EntryCursor } from '../../base/ports/store/types.js';
import { isSuperseded } from '../../base/memory/liveness.js';

/** Test-only seam: `runSleep` overrides force a phase to throw into emitSleepAudit's `partial:
 * true` row, or shrink the pages dedup, the audit and ambient read; production never sets them. */
export interface SleepPhases {
  consolidate: typeof runConsolidation;
  deduplicateStore: typeof deduplicateStore;
  auditMemories: typeof auditMemories;
  autoShare: typeof autoShare;
  computeAmbientState: typeof ambientStateFromTallies;
  loadPendingExtractionTenants: (
    store: StoreWith<'consolidation'>,
  ) => Promise<DirtyTenantSnapshot['dirtyTenants']>;
  extractGraph: (
    store: StoreWith<'graphRebuild' | 'graphReads' | 'objects'>,
    tenantId: string,
  ) => ExtractResult | Promise<ExtractResult>;
  pageSize: number;
}

const DEFAULT_SLEEP_PHASES: SleepPhases = {
  consolidate: runConsolidation,
  deduplicateStore,
  auditMemories,
  autoShare,
  computeAmbientState: ambientStateFromTallies,
  loadPendingExtractionTenants: (store) => store.consolidation.dirtyGraphTenants(),
  extractGraph: extractGraphChunked,
  pageSize: 1000,
};

/** Phase counters the consolidate audit row reports, filled in as each phase completes. */
interface SleepCounts {
  consolidation: number;
  dedup: number;
  auditDeleted: number;
  ambient: number;
}

type ConsolidateOutcome = Awaited<ReturnType<SleepPhases['consolidate']>>;
type DedupOutcome = Awaited<ReturnType<SleepPhases['deduplicateStore']>>;

interface DirtyTenantSnapshot {
  dirtyTenants: { tenantId: string; maxPendingId: number }[];
  error: string | null;
}

// Before consolidation, so that no merge of this sleep or an earlier one keeps a closed note's words.
async function closeBeforeConsolidation(
  ctx: SleepContext,
  dryRun: boolean,
): Promise<Pick<SleepResult, 'closedOld'>> {
  const closed: Pick<SleepResult, 'closedOld'> = {};
  if (ctx.config.smallModel.closeOldNote && !dryRun) {
    await (await import('./close-old.js')).closeOldNotes(ctx, closed);
  }
  return closed;
}

/** `sleepWholeStore` with its phase dependencies overridable; tests pass stubs here, so the seam
 * never touches the public `SleepOptions`. */
export async function runSleep(
  ctx: SleepContext,
  opts: SleepOptions,
  overrides: Partial<SleepPhases> = {},
): Promise<SleepResult> {
  const dryRun = Boolean(opts.dryRun);
  const phases: SleepPhases = { ...DEFAULT_SLEEP_PHASES, ...overrides };

  // Phase counters for the consolidate audit emit (in finally), accumulated per phase so a partial
  // failure still reports what got done.
  const counts: SleepCounts = { consolidation: 0, dedup: 0, auditDeleted: 0, ambient: 0 };
  let phaseError: { thrown: unknown } | null = null;

  try {
    return await runSleepPhases(ctx, opts, phases, counts);
  } catch (err) {
    phaseError = { thrown: err };
    throw err;
  } finally {
    await emitSleepAudit(ctx, { opts, dryRun, counts, phaseError });
  }
}

async function runSleepPhases(
  ctx: SleepContext,
  opts: SleepOptions,
  phases: SleepPhases,
  counts: SleepCounts,
): Promise<SleepResult> {
  const dryRun = Boolean(opts.dryRun);
  const startedAt = ctx.infra.clock();
  const closed = await closeBeforeConsolidation(ctx, dryRun);
  const snapshot = await snapshotDirtyTenants(ctx, phases, dryRun);
  const { result, pages, rebuiltIds } = await runCorePhases(ctx, phases, dryRun, counts);
  Object.assign(result, closed);

  if (dryRun) return result;
  await indexSleptRows(ctx, startedAt, rebuiltIds);

  // Phase 4: Auto-share high-transfer-score memories to global.
  // The sleep's own store is done by now, so a global store that takes no copy, as in a sandbox
  // with a read-only home, costs the copies and not the phases after them.
  if (!opts.noShare) {
    try {
      await shareOnSleep(ctx, phases, result);
    } catch (shareErr) {
      log.warn(
        `sleep: nothing was shared to the global store: ${errorMessage(shareErr)}`,
        errorFields(shareErr),
      );
    }
  }

  // Phase 5: Post-sleep ambient state summary.
  counts.ambient = await summarizeAmbient(ctx, phases, result, pages);

  await drainGraphQueue(ctx, phases, snapshot, result);
  await mergeSearchIndex(ctx, opts);
  // Loaded here, so that a command that does not sleep starts without the embed code.
  await (await import('./missed-vectors.js')).embedMissedRows(ctx, result);
  // Last, so that a slow model holds up no other phase.
  if (ctx.config.smallModel.sortPairs) {
    await (await import('./sort-pairs.js')).sortNewPairs(ctx, result);
  }
  return result;
}

const MAX_NEW_ROWS = 1000;

/** Embeds the rows of any tenant that sleep gave new text or created at `since` or later, one at a
 * time; the first that does not reach the index ends the run, so a provider that is off or down
 * costs one try. */
async function indexSleptRows(
  ctx: SleepContext,
  since: Date,
  rebuiltIds: readonly string[],
): Promise<void> {
  const newest = await ctx.store.entriesWhere(
    { tenantId: ALL_TENANTS },
    { limit: MAX_NEW_ROWS, newest: true },
  );
  const created = newest.entries.filter((e) => Date.parse(e.created) >= since.getTime());
  const rebuilt = await ctx.store.entriesByIds(rebuiltIds, ALL_TENANTS);
  for (const entry of [...rebuilt, ...created]) {
    if ((await indexInBackground(ctx, entry)) !== 'indexed') return;
  }
}

async function mergeSearchIndex(ctx: SleepContext, { rewriteFile }: SleepOptions): Promise<void> {
  try {
    await ctx.store.consolidation.mergeSearchIndex?.({ rewriteFile });
  } catch (mergeErr) {
    log.warn(
      `sleep: removed words can stay in the store's file until the next sleep: ${errorMessage(mergeErr)}`,
      errorFields(mergeErr),
    );
  }
}

interface CorePhasesRun {
  readonly result: SleepResult;
  readonly pages: () => AsyncIterable<MemoryEntry[]>;
  readonly rebuiltIds: readonly string[];
}

/** Phases 1 to 3, the ones a dry run also runs. */
async function runCorePhases(
  ctx: SleepContext,
  phases: SleepPhases,
  dryRun: boolean,
  counts: SleepCounts,
): Promise<CorePhasesRun> {
  // Phase 1: Consolidation.
  const { store } = ctx;
  const consolidateResult = await phases.consolidate(store, {
    dryRun,
    config: ctx.config,
    tenantId: ctx.tenantId,
    llm: ctx.infra.llm,
    now: ctx.infra.clock(),
    strength: strengthOf(ctx),
  });
  counts.consolidation = consolidateResult.semanticCreated + consolidateResult.merged;
  const result = sleepResultFrom(consolidateResult, dryRun);

  // Consolidate's own read predates its writes, so it cannot stand in for these. Dedup, the audit
  // and ambient each page through the store after the phase before them wrote, holding one page at
  // a time.
  const pages = (): AsyncIterable<MemoryEntry[]> => entryPages(store, phases.pageSize);
  const goneAfterConsolidate = new Set(dryRun ? leftActiveMemory(consolidateResult) : []);

  // Phase 2: Dedup (post-consolidate near-duplicate cleanup; a dry run skips rows consolidation
  // would remove).
  const actor = ctx.actor.subject;
  const dedupPages = pagesWithout(pages(), goneAfterConsolidate);
  const dedupResult = await phases.deduplicateStore(store, { dryRun, actor, pages: dedupPages });
  counts.dedup = dedupResult.removed;
  if (dedupResult.removed > 0) result.deduped = dedupSummary(dedupResult);

  // Phase 3: Quality audit (remove junk, report warnings; a dry run skips rows earlier phases would
  // remove).
  const dedupGone = dryRun ? dedupResult.pairs.map((p) => p.removed) : [];
  const goneAfterDedup = new Set([...goneAfterConsolidate, ...dedupGone]);
  const auditOptions = { dryRun, result, pages: () => pagesWithout(pages(), goneAfterDedup) };
  counts.auditDeleted = await runQualityAudit(ctx, phases, auditOptions);
  return { result, pages, rebuiltIds: consolidateResult.rebuiltIds ?? [] };
}

// Taken before any memory-deleting phase: queue rows cascade-delete with their mirror, so a later
// read would miss tenants dedup touched. Fail-soft: a failed read skips the graph refresh this
// sleep and never aborts core sleep.
async function snapshotDirtyTenants(
  ctx: SleepContext,
  phases: SleepPhases,
  dryRun: boolean,
): Promise<DirtyTenantSnapshot> {
  const snapshot: DirtyTenantSnapshot = { dirtyTenants: [], error: null };
  if (!dryRun) {
    try {
      snapshot.dirtyTenants = await phases.loadPendingExtractionTenants(ctx.store);
    } catch (snapErr) {
      snapshot.error = errorMessage(snapErr);
      log.warn(
        `sleep: dirty-tenant snapshot failed, so no graph refresh this sleep: ${snapshot.error}`,
        errorFields(snapErr),
      );
    }
  }
  return snapshot;
}

function sleepResultFrom(consolidateResult: ConsolidateOutcome, dryRun: boolean): SleepResult {
  const result: SleepResult = {
    active: consolidateResult.decayed,
    removed: consolidateResult.removed,
    mergedEpisodic: consolidateResult.merged,
    newSemantic: consolidateResult.semanticCreated,
    dryRun,
    events: consolidateResult.events,
  };
  // Set only when non-zero, so a store without dormant memories gets a byte-identical result (HTTP
  // /v1/sleep, the CLI render snapshot).
  if (consolidateResult.dormant > 0) {
    result.dormant = consolidateResult.dormant;
  }
  if (consolidateResult.dormantExpired > 0) {
    result.dormantExpired = consolidateResult.dormantExpired;
  }
  const merges = consolidateResult.events.filter((e) => e.kind === 'mergeHeld').length;
  if (merges > 0) result.held = { junk: 0, merges };
  return result;
}

function leftActiveMemory(consolidateResult: ConsolidateOutcome): string[] {
  const dormant = consolidateResult.events.flatMap((e) => (e.kind === 'dormant' ? [e.id] : []));
  return [...(consolidateResult.removedIds ?? []), ...dormant];
}

function dedupSummary(dedupResult: DedupOutcome): NonNullable<SleepResult['deduped']> {
  const groups = groupDedupPairs(dedupResult.pairs);
  return {
    removed: dedupResult.removed,
    semDups: groups.semantic.length,
    epiDups: groups.episodic.length,
    crossDups: groups.cross.length,
  };
}

/** Every row of every tenant in load order, `limit` per read. */
async function* entryPages(
  store: StoreWith<'consolidation'>,
  limit: number,
): AsyncGenerator<MemoryEntry[]> {
  let after: EntryCursor | undefined;
  do {
    const page = await store.entriesWhere({ tenantId: ALL_TENANTS }, { limit, after });
    yield page.entries;
    after = page.next ?? undefined;
  } while (after);
}

async function* pagesWithout(
  pages: AsyncIterable<MemoryEntry[]>,
  gone: ReadonlySet<string>,
): AsyncGenerator<MemoryEntry[]> {
  for await (const page of pages) yield page.filter((e) => !gone.has(e.id));
}

interface QualityAuditOptions {
  readonly dryRun: boolean;
  readonly result: SleepResult;
  readonly pages: () => AsyncIterable<MemoryEntry[]>;
}

/** Whether a person decided the row in the review queue or wrote it there: an edit or a merge names
 * the decided row in `parents`. Such a row stays after review mode goes off. */
async function decidedInReview(
  store: ContextWith<never, 'quarantine'>['store'],
  { tenantId, id, parents }: MemoryEntry,
): Promise<boolean> {
  for (const known of [id, ...parents]) {
    const record = await store.quarantine?.readQuarantined?.(tenantId, known);
    if (record && record.status !== 'pending') return true;
  }
  return false;
}

/** Counts audit errors deleted (or that would be under dryRun); each row is judged alone, so
 * pages need no shared state beyond the issues found. */
async function runQualityAudit(
  ctx: ContextWith<SleepGroup, 'quarantine'>,
  phases: SleepPhases,
  options: QualityAuditOptions,
): Promise<number> {
  const { dryRun, result, pages } = options;
  const { enabled: holds } = ctx.config.review;
  const issues: AuditIssue[] = [];
  for await (const rows of pages()) {
    const backing = await ctx.store.auditMaintenance.objectBackedAmong(rows.map((e) => e.id));
    const byId = new Map(rows.map((e) => [e.id, e]));
    for (const issue of phases.auditMemories(rows, backing).issues) {
      const row = byId.get(issue.memoryId);
      const deletes = !holds && issue.severity === 'error';
      if (deletes && row && (await decidedInReview(ctx.store, row))) continue;
      issues.push(issue);
    }
  }
  if (issues.length === 0) return 0;
  const errors = issues.filter((i) => i.severity === 'error');
  const warnings = issues.filter((i) => i.severity === 'warning');
  let gone: string[] = [];
  if (holds) {
    const held = await auditHoldErrors(ctx, 'sleep-audit', errors, dryRun);
    if (held.length > 0) {
      result.held = { junk: held.length, merges: result.held?.merges ?? 0 };
    }
  } else {
    gone = dryRun
      ? errors.map((issue) => issue.memoryId)
      : await auditRemoveErrors(ctx, 'sleep-audit', errors);
  }
  if (gone.length > 0 || warnings.length > 0) {
    result.audit = {
      errorsRemoved: gone.length,
      warningCount: warnings.length,
    };
  }
  return gone.length;
}

async function shareOnSleep(
  ctx: ContextWith<SleepGroup, 'sharing' | 'folderFiles'>,
  phases: SleepPhases,
  result: SleepResult,
): Promise<void> {
  // No global target means a store with no operator's global store beside it, as context reads it.
  const target = globalTargetOf(ctx);
  const { store } = ctx;
  const { sharing, folderFiles } = store;
  if (
    !ctx.config.autoShareOnSleep ||
    target === undefined ||
    sharing === undefined ||
    folderFiles === undefined
  ) {
    return;
  }
  // Both skip counters are surfaced so the secret veto and the rejection tombstone are observable,
  // not silent.
  const autoShareStats = { secretSkipped: 0, rejectedSkipped: 0 };
  const shared = await withDetached(ctx, (detached) =>
    phases.autoShare(
      {
        store: {
          sharing,
          folderFiles,
          entriesWhere: (filter, page) => store.entriesWhere(filter, page),
        },
      },
      target,
      {
        tenantId: ALL_TENANTS,
        minScore: AUTO_SHARE_MIN_SCORE,
        stats: autoShareStats,
        embed: ctx.infra,
        detached,
      },
    ),
  );
  if (shared.length > 0) {
    result.shared = shared.length;
  }
  if (autoShareStats.secretSkipped > 0) {
    result.secretSkipped = autoShareStats.secretSkipped;
  }
  if (autoShareStats.rejectedSkipped > 0) {
    result.rejectedSkipped = autoShareStats.rejectedSkipped;
  }
}

/** Returns the ambient total the audit row reports: 0 when ambient is off or no current row is
 * left. */
async function summarizeAmbient(
  ctx: Context,
  phases: SleepPhases,
  result: SleepResult,
  pages: () => AsyncIterable<MemoryEntry[]>,
): Promise<number> {
  if (!ctx.config.ambient.enabled) return 0;
  // One running tally at one `now`, so the float sums match one whole read row for row.
  const now = ctx.infra.clock();
  const rules = strengthOf(ctx);
  const tallies = tallyAmbientEntries([], now, rules);
  for await (const page of pages()) {
    foldAmbientRows(
      tallies,
      page.filter((e) => !isSuperseded(e) && !staysForReview(e)),
      now,
      rules,
    );
  }
  if (tallies.total === 0) return 0;
  result.ambient = phases.computeAmbientState(tallies);
  return result.ambient.totalMemories;
}

// Phase 6: rebuild the graph of every tenant marked dirty since the last sleep, so graph recall
// runs on fresh data. Fault-isolated: consolidation has already committed, so no failure here
// aborts sleep; a failed tenant stays pending.
async function drainGraphQueue(
  ctx: SleepContext,
  phases: SleepPhases,
  snapshot: DirtyTenantSnapshot,
  result: SleepResult,
): Promise<void> {
  try {
    if (snapshot.error) {
      // Core sleep already succeeded; surface the skipped graph refresh as an event.
      result.events = [
        ...(result.events ?? []),
        { kind: 'graphSnapshotFailed', message: snapshot.error },
      ];
    }
    const rebuilt: GraphTotals = { tenants: 0, entities: 0, relations: 0 };
    // dirtyTenants was snapshotted before the memory-deleting phases above.
    for (const { tenantId, maxPendingId } of snapshot.dirtyTenants) {
      await rebuildDirtyTenant(ctx, { phases, dirty: { tenantId, maxPendingId }, rebuilt, result });
    }
    if (rebuilt.tenants > 0) {
      result.graph = rebuilt;
    }
  } catch (graphErr) {
    log.warn(`sleep: graph drain phase failed: ${errorMessage(graphErr)}`, errorFields(graphErr));
    result.events = [
      ...(result.events ?? []),
      { kind: 'graphDrainFailed', message: errorMessage(graphErr) },
    ];
  }
}

type GraphTotals = NonNullable<SleepResult['graph']>;

interface RebuildDirtyTenantOptions {
  readonly phases: SleepPhases;
  readonly dirty: DirtyTenantSnapshot['dirtyTenants'][number];
  readonly rebuilt: GraphTotals;
  readonly result: SleepResult;
}

/** Rebuilds one dirty tenant's graph into `rebuilt` and drains its queue; a failure is an event
 * and the tenant stays pending. */
async function rebuildDirtyTenant(
  ctx: SleepContext,
  { phases, dirty, rebuilt, result }: RebuildDirtyTenantOptions,
): Promise<void> {
  try {
    const ext = await phases.extractGraph(ctx.store, dirty.tenantId);
    // Count the rebuild as soon as it succeeds; it happened regardless of the drain-mark below.
    rebuilt.tenants += 1;
    rebuilt.entities += ext.entities;
    rebuilt.relations += ext.relations;
    if (ext.skipped) {
      result.events = [
        ...(result.events ?? []),
        { kind: 'graphStaleOpsSkipped', count: ext.skipped },
      ];
    }
    // Watermark drain: only items enqueued before this rebuild started are marked; later arrivals
    // stay pending. Marked only after the last chunk, so a run stopped between chunks leaves the
    // tenant for the next one.
    await ctx.store.consolidation.markGraphDrained(dirty.tenantId, dirty.maxPendingId);
  } catch (tenantErr) {
    log.warn(
      `sleep: graph extract failed for tenant ${dirty.tenantId}, left pending: ${errorMessage(tenantErr)}`,
      errorFields(tenantErr),
    );
    result.events = [
      ...(result.events ?? []),
      { kind: 'graphExtractFailed', message: errorMessage(tenantErr) },
    ];
  }
}

interface SleepAuditMetadata {
  consolidationCount: number;
  dedupCount: number;
  auditDeletedCount: number;
  ambientTotal: number;
  dryRun: boolean;
  noShare: boolean;
  partial: boolean;
  triggeredByTenant: string;
  errorMessage?: string;
  nextUnitIds?: string[];
}

interface EmitSleepAuditOptions {
  readonly opts: SleepOptions;
  readonly dryRun: boolean;
  readonly counts: SleepCounts;
  readonly phaseError: { thrown: unknown } | null;
}

// One 'consolidate' row per sleep, emitted from finally so a partial failure still reports what got
// done. An audit failure is logged and never replaces the original phase error.
async function emitSleepAudit(
  ctx: SleepContext,
  { opts, dryRun, counts, phaseError }: EmitSleepAuditOptions,
): Promise<void> {
  try {
    // Tagged '__host__' because sleep is host-wide; the actor still names the operator who ran it.
    const sleepAuditMetadata: SleepAuditMetadata = {
      consolidationCount: counts.consolidation,
      dedupCount: counts.dedup,
      auditDeletedCount: counts.auditDeleted,
      ambientTotal: counts.ambient,
      dryRun,
      noShare: opts.noShare ?? false,
      partial: phaseError !== null,
      triggeredByTenant: ctx.tenantId, // preserve for audit forensics
    };
    if (phaseError) sleepAuditMetadata.errorMessage = errorMessage(phaseError.thrown);
    // A flush stopped between chunks names the unit it would have committed next, so a unit that
    // fails every night can be found.
    const nextUnitIds = failedUnitOf(
      phaseError?.thrown instanceof Error ? phaseError.thrown : null,
    );
    if (nextUnitIds) sleepAuditMetadata.nextUnitIds = nextUnitIds;
    await ctx.store.appendAuditEvents([
      {
        tenantId: '__host__',
        actor: ctx.actor.subject,
        op: 'consolidate',
        metadata: { ...sleepAuditMetadata },
      },
    ]);
  } catch (auditErr) {
    // Logged, never thrown: a second failure must not mask the original phaseError.
    reportAuditWriteFailure('consolidate', auditErr);
  }
}
