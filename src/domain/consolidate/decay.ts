import { MemoryEntry } from '../../base/memory/entry.js';
import { calculateStrength, type DecayBasis } from '../../base/memory/strength.js';
import { detectSecret } from '../../base/util/secret-detect.js';
import { chunked } from '../../base/util/chunked.js';
import {
  mvCandidate,
  rankCandidates,
  rescueSet,
  validateWeights,
  type MvCandidate,
  type MvRankInfo,
} from './memory-value.js';
import type { ConsolidationResult, SleepRun } from './run.js';
import { DAY_MS } from '../../base/util/time.js';
import type { SleepStart } from '../../base/ports/store/consolidation.js';

export const DECAY_THRESHOLD = 0.05;
// Saving each small daily drop rewrote most rows and their files every sleep; recall rank moves by
// half this step at most.
const STRENGTH_REFRESH_STEP = 0.01;

/** The sleep count (the stored one, else the runs on record) and the average days between the
 * recent runs, 0 with fewer than two, which session-based and adaptive decay read. */
export function sessionDecayContext({
  sleepCount,
  recentRuns,
}: Pick<SleepStart, 'sleepCount' | 'recentRuns'>): Required<
  Pick<DecayBasis, 'sleepCount' | 'avgSessionIntervalDays'>
> {
  const count = sleepCount || recentRuns.length;
  if (recentRuns.length < 2) return { sleepCount: count, avgSessionIntervalDays: 0 };
  const timestamps = recentRuns.map((at) => new Date(at).getTime()).reverse();
  let totalInterval = 0;
  for (let i = 1; i < timestamps.length; i++) totalInterval += timestamps[i] - timestamps[i - 1];
  const avgMs = totalInterval / (timestamps.length - 1);
  return { sleepCount: count, avgSessionIntervalDays: Math.max(0, avgMs / DAY_MS) };
}

/** What the decay pass hands to the conflict check and the rescue audit at the end of the run. */
export interface DecayOutcome {
  rescuedIds: Set<string>;
  rescuedEntries: Array<Pick<MemoryEntry, 'id' | 'tenantId'>>;
  /** The rank of each condemned row and of each row whose score is not finite. */
  rankById: Map<string, MvRankInfo>;
}

// Leaving active memory: a raw receipt stays (the append-only trigger aborts DELETE for the whole
// batch; stored strength refreshed) but sits out this cycle; others go dormant when config.dormant
// is on, else are deleted. Only called for rows `retirable` allows.
function retireFaded(run: SleepRun, entry: MemoryEntry, strength: number): void {
  const { result } = run;
  // A faded secret is deleted, never kept dormant: keeping it would hold a credential on disk that
  // the user reasonably expects forgetting removed.
  if (run.config.dormant.enabled && !detectSecret(entry).flagged) {
    result.dormant++;
    result.events.push({ kind: 'dormant', id: entry.id, strength, threshold: DECAY_THRESHOLD });
    run.pendingDormant.push({
      entry: { ...entry, strength },
      strength,
      reason: 'decay',
      dormantAt: run.now.toISOString(),
    });
    return;
  }
  result.removed++;
  result.events.push({ kind: 'removed', id: entry.id, strength, threshold: DECAY_THRESHOLD });
  run.pendingDeletes.push(entry.id);
}

/** Keeps an entry with its live strength cached; only strength is a cached computation,
 * confidence stays as stored. */
function keepSurvivor(
  run: SleepRun,
  entry: Pick<MemoryEntry, 'id' | 'strength'>,
  strength: number,
): void {
  run.survivors.keep(entry.id, strength);
  // Negated so a stored strength that is not a number still gets its refresh.
  if (!run.dryRun && !(Math.abs(strength - entry.strength) < STRENGTH_REFRESH_STEP)) {
    run.pendingRefreshes.push({ id: entry.id, strength });
  }
  run.result.decayed++;
}

/** Notes the row's DAG parent for the flush's family units, then returns its live strength. */
function liveStrength(run: SleepRun, entry: MemoryEntry): number {
  if (entry.dagParentId) run.parentOf.set(entry.id, entry.dagParentId);
  return calculateStrength(entry, run.now, run.strength, run.decayOpts);
}

// Memory-value flag OFF runs the single-phase loop below; ON classifies every entry with zero
// commits, runs rescueSet per tenant, then commits. Rescued entries stay full survivors for this
// cycle's later passes.
export async function decayPass(run: SleepRun): Promise<DecayOutcome> {
  if (run.config.memoryValue.enabled) return decayWithMemoryValue(run);
  for await (const page of run.rows.pages()) {
    for (const entry of page) {
      const strength = liveStrength(run, entry);
      if (run.retirable(entry) && strength < DECAY_THRESHOLD) {
        retireFaded(run, entry, strength);
      } else {
        keepSurvivor(run, entry, strength);
      }
    }
  }
  return { rescuedIds: new Set(), rescuedEntries: [], rankById: new Map() };
}

// A non-finite feature (e.g. a malformed `created`) scores -Infinity and can never be rescued, so
// name those entries in one warning rather than leave it a silent NaN detail.
function reportNonFiniteScores(
  result: ConsolidationResult,
  rankById: Map<string, MvRankInfo>,
): void {
  const nonFiniteIds = [...rankById.entries()]
    .filter(([, info]) => !Number.isFinite(info.score))
    .map(([id]) => id);
  if (nonFiniteIds.length > 0) {
    result.events.push({ kind: 'nonFiniteScores', ids: nonFiniteIds });
  }
}

/** One loaded row's decay verdict: all the commit phase keeps of a row it does not retire. */
interface Verdict {
  id: string;
  tenant_id: string;
  strength: number;
  live: number;
  condemned: boolean;
}

// --- Phase 1: classify (zero commits) ---
async function classifyByStrength(run: SleepRun) {
  const verdicts: Verdict[] = [];
  const candidates: MvCandidate[] = [];
  // The weights were trained on clock-basis strength, so only the model carries over, never the
  // decay basis.
  const mvRules = run.strength;
  for await (const page of run.rows.pages()) {
    for (const entry of page) {
      const live = liveStrength(run, entry);
      const condemned = run.retirable(entry) && live < DECAY_THRESHOLD;
      verdicts.push({
        id: entry.id,
        tenant_id: entry.tenantId,
        strength: entry.strength,
        live,
        condemned,
      });
      if (!entry.pinned) candidates.push(mvCandidate(entry, run.now, mvRules));
    }
  }
  return { verdicts, candidates };
}

function reportRescue(
  result: ConsolidationResult,
  id: string,
  strength: number,
  rank: MvRankInfo | undefined,
): void {
  result.events.push({ kind: 'rescued', id, strength, threshold: DECAY_THRESHOLD, rank });
}

async function decayWithMemoryValue(run: SleepRun): Promise<DecayOutcome> {
  const { verdicts, candidates } = await classifyByStrength(run);
  const condemnedIds = new Set(verdicts.filter((v) => v.condemned).map((v) => v.id));
  // Phase 2a: rescue decision (pure compute); runs under --dry-run too (only the pendingDeletes
  // flush and the logRun audit write are !dryRun-gated).

  // Fail-loud must not depend on condemnation traffic: validate the frozen weights even when
  // nothing is condemned.
  validateWeights();
  let rankById: Map<string, MvRankInfo> = new Map();
  let rescuedIds = new Set<string>();
  if (condemnedIds.size > 0) {
    // Ranks only the rows a rescue or the warning reads, so ranking a tenant holds no row's text
    // but a tie's.
    rankById = await rankCandidates(
      candidates,
      (id) => condemnedIds.has(id),
      (ids) => run.rows.pagesOf(ids),
    );
    // The precomputed ranks are all rescueSet reads, so it is handed no rows.
    rescuedIds = rescueSet([], condemnedIds, run.now, { precomputedRanks: rankById });
    reportNonFiniteScores(run.result, rankById);
  }
  return {
    rescuedIds,
    rescuedEntries: await commitVerdicts(run, verdicts, rescuedIds, rankById),
    rankById,
  };
}

// --- Phase 2b: commit in run order --- Rescued entries appended at the tail would be starved by
// order-sensitive passes like extraction's slice(0,20).
async function commitVerdicts(
  run: SleepRun,
  verdicts: readonly Verdict[],
  rescuedIds: ReadonlySet<string>,
  rankById: ReadonlyMap<string, MvRankInfo>,
): Promise<DecayOutcome['rescuedEntries']> {
  // Carried forward to logRun, where the mv_rescue audit rows are written: writing them here,
  // before batchWriteAndDelete, would assert rescues whose effects might never land if a later
  // phase throws.
  const rescuedEntries: DecayOutcome['rescuedEntries'] = [];
  for (const page of chunked(verdicts, run.rows.pageRows)) {
    const faded = page.filter((v) => v.condemned && !rescuedIds.has(v.id)).map((v) => v.id);
    const fadedRows = new Map((await run.rows.read(faded)).map((row) => [row.id, row]));
    for (const v of page) {
      if (!v.condemned) {
        keepSurvivor(run, v, v.live);
      } else if (rescuedIds.has(v.id)) {
        // Confidence is left alone: it is an epistemic tier resolveConfidence derives, not a cached
        // computation.
        keepSurvivor(run, v, v.live);
        rescuedEntries.push({ id: v.id, tenantId: v.tenant_id });
        reportRescue(run.result, v.id, v.live, rankById.get(v.id));
      } else {
        const row = fadedRows.get(v.id);
        if (row) retireFaded(run, row, v.live);
      }
    }
  }
  return rescuedEntries;
}
