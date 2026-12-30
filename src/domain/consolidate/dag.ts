import {
  createMemory,
  DAG_LEVEL,
  EXTRACTED_TAG,
  Layer,
  type MemoryEntry,
} from '../../base/memory/entry.js';
import { RejectedValueError } from '../../base/errors/api-errors.js';
import { generateDagSummary, type DagSummaryOptions } from './dag-summary.js';
import { rebuildRetryAfter } from './retry-holds.js';
import { overlapPartners } from './overlap-index.js';
import { derivationScope, derivationPartitionKey } from '../../base/scope/recall-scope.js';
import { staysForReview } from '../../base/memory/keep-rules.js';
import { isRetired } from '../../base/memory/merged-row.js';
import { neverAutoShareTags } from '../sharing/share.js';
import { untrustedMarks } from '../trust/instruction-detect.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { CLI_ACTOR } from '../../base/scope/actor.js';
import type { LlmFailure } from '../../base/ports/llm.js';
import type { StoreWith } from '../../base/ports/store.js';
import type { Consolidation } from '../../base/ports/store/consolidation.js';
import { applyRebuild, settleFreshSummary } from './summary-settle.js';
import { truncateCodePointSafe } from '../../base/util/code-point-cut.js';

const SUMMARY_FALLBACK_CHARS = 40;
export const DEFAULT_SUMMARY_CAP = 20;
// Facts join a cluster when their tag sets overlap at least this much.
const CLUSTER_JACCARD_MIN = 0.5;
const MIN_SUMMARY_MEMBERS = 3;
const MIN_PROFILE_MEMBERS = 2;

/** Sleep's store: the summary reads and writes, and the row writes every store has. */
type DagStore = StoreWith<'consolidation' | 'lessonWrites'>;

/** The summary options plus the config's default half-life, which new summaries start on. */
export type DagBuildOptions = DagSummaryOptions & { baseHalfLifeDays: number; now: Date };

export interface FactCluster {
  label: string;
  members: MemoryEntry[];
  entityTags: string[];
}

export function clusterFacts(facts: MemoryEntry[]): FactCluster[] {
  if (facts.length === 0) return [];

  const entityTags = facts.map((f) =>
    f.tags.filter((t) => t.startsWith('speaker:') || t.startsWith('topic:')),
  );

  const tagSets = entityTags.map((tags) => new Set(tags));
  // No threshold here: a repeated tag counts twice in `shared`, so the join's own cut would lose pairs.
  const partnersOf = overlapPartners(tagSets);
  const assigned = new Set<number>();
  const clusters: FactCluster[] = [];

  for (let i = 0; i < facts.length; i++) {
    if (assigned.has(i)) continue;
    const cluster: number[] = [i];
    assigned.add(i);

    for (const j of partnersOf(i)) {
      if (assigned.has(j)) continue;
      const shared = entityTags[i].filter((t) => tagSets[j].has(t)).length;
      const inBoth = [...tagSets[i]].filter((t) => tagSets[j].has(t)).length;
      if (shared / (tagSets[i].size + tagSets[j].size - inBoth) >= CLUSTER_JACCARD_MIN) {
        cluster.push(j);
        assigned.add(j);
      }
    }

    const members = cluster.map((idx) => facts[idx]);
    const sharedTags = entityTags[cluster[0]].filter((t) =>
      cluster.every((idx) => tagSets[idx].has(t)),
    );
    const label =
      sharedTags.map((t) => t.split(':')[1]).join(': ') ||
      truncateCodePointSafe(members[0].content, SUMMARY_FALLBACK_CHARS);

    clusters.push({ label, members, entityTags: sharedTags });
  }

  return clusters;
}

export interface DagBuildResult {
  candidateClusters: number;
  summariesCreated: number;
  factsLinked: number;
  /** Clusters skipped because the summary matched a rejected value. Re-parenting writes are guard-exempt (same id +
   *  content), so only summary-creation refusals count. */
  rejected: number;
}

// Partition before clustering so one LLM summary never mixes tenants; Map keeps insertion order, so
// a single-tenant store iterates as before. buildEntityProfiles partitions its L2s with this same
// key.
function partitionFactsByTenant(unparented: MemoryEntry[]): Map<string, MemoryEntry[]> {
  const unparentedByTenant = new Map<string, MemoryEntry[]>();
  for (const fact of unparented) {
    const key = derivationPartitionKey(fact.tenantId, fact.scope, fact.originProject);
    const bucket = unparentedByTenant.get(key);
    if (bucket) bucket.push(fact);
    else unparentedByTenant.set(key, [fact]);
  }
  return unparentedByTenant;
}

/** Where one partition's derived rows land: its members' own tenant, scope and project. */
interface PartitionHome {
  tenantId: string;
  scope: string | null;
  originProject: string | null | undefined;
  baseHalfLifeDays: number;
  now: Date;
}

/** The members as they stand now: writing back the rows read before a model call would undo a
 * forget, supersede or review hold made during it. */
async function liveMembers(
  store: DagStore,
  members: readonly MemoryEntry[],
): Promise<MemoryEntry[]> {
  const ids = members.map((m) => m.id);
  const rows = await store.entriesByIds(ids, members[0].tenantId);
  return rows.filter((row) => !isRetired(row) && !row.dagParentId && !staysForReview(row));
}

/** The rows the facts were extracted from: facts an older release made carry no untrusted mark of
 * their own. */
async function sourceRows(store: DagStore, facts: readonly MemoryEntry[]): Promise<MemoryEntry[]> {
  const ids = facts.flatMap((f) => (f.extractedFrom ? [f.extractedFrom] : []));
  return store.entriesByIds([...new Set(ids)], facts[0].tenantId);
}

/** The L2 summary entry for one cluster, landing in the facts' own tenant and scope. */
function createClusterSummaryEntry(
  summary: string,
  cluster: FactCluster,
  home: PartitionHome,
  sources: readonly MemoryEntry[],
): MemoryEntry {
  const memberCreatedAts = cluster.members.map((m) => m.created).sort();
  // Every cluster member shares home.tenantId (tenant partition above), so the summary lands in the
  // facts' tenant, not 'default'.
  const summaryEntry = createMemory(
    summary,
    {
      layer: Layer.Semantic,
      tags: [
        ...cluster.entityTags,
        ...neverAutoShareTags(cluster.members),
        ...untrustedMarks([...cluster.members, ...sources]),
        'dag-summary',
      ],
      confidence: 'inferred',
      dagLevel: DAG_LEVEL.topic,
      tenantId: home.tenantId,
      scope: home.scope,
      baseHalfLifeDays: home.baseHalfLifeDays,
    },
    home.now,
  );
  summaryEntry.originProject = home.originProject;
  // Cache descendant_count + earliest/latest_at on the summary row so DAG-aware recall can reason
  // about scope without walking the children.
  summaryEntry.descendantCount = cluster.members.length;
  summaryEntry.earliestAt = memberCreatedAts[0];
  summaryEntry.latestAt = memberCreatedAts[memberCreatedAts.length - 1];
  return summaryEntry;
}

interface SummarizeClusterOptions {
  readonly cluster: FactCluster;
  readonly home: PartitionHome;
  readonly opts: DagSummaryOptions;
  readonly result: DagBuildResult;
}

/** Summarize one eligible cluster, write the summary, then re-parent its members under it. */
async function summarizeCluster(
  store: DagStore,
  { cluster, home, opts, result }: SummarizeClusterOptions,
): Promise<void> {
  const summary = await generateDagSummary(
    cluster.label,
    cluster.members.map((m) => m.content),
    opts,
  );
  if (!summary) return;

  const members = await liveMembers(store, cluster.members);
  // The model read every member, so its text may quote one that is gone now.
  if (members.length !== cluster.members.length) return;
  const sources = await sourceRows(store, members);
  const summaryEntry = createClusterSummaryEntry(summary, { ...cluster, members }, home, sources);
  // A refused summary skips only this cluster. writeEntry's guard reads tenantId off the entry
  // (home.tenantId), so it already checks this tenant's tombstones: no separate check here.
  try {
    await store.entryWrites.writeEntry({ entry: summaryEntry, actor: CLI_ACTOR });
  } catch (err) {
    if (err instanceof RejectedValueError) {
      result.rejected++;
      log.warn(
        `buildDag: cluster "${cluster.label}" skipped: summary matches a rejected value`,
        errorFields(err),
      );
      return;
    }
    throw err;
  }
  result.summariesCreated++;

  const linked = members.map((member) => ({ ...member, dagParentId: summaryEntry.id }));
  await store.lessonWrites.writeTogether(linked);
  result.factsLinked += linked.length;
  await settleFreshSummary(store, summaryEntry, 'buildDag', 'buildDag-clean');
}

/** A fact an older hippo extracted sits at level 0; only extraction sets `extractedFrom`. */
export function isExtractedFact(e: MemoryEntry): boolean {
  if (!e.tags.includes(EXTRACTED_TAG)) return false;
  return e.dagLevel === DAG_LEVEL.extracted || (e.dagLevel === 0 && !!e.extractedFrom);
}

export async function buildDag(
  store: DagStore,
  facts: MemoryEntry[],
  opts: DagBuildOptions & { cap?: number },
): Promise<DagBuildResult> {
  const result: DagBuildResult = {
    candidateClusters: 0,
    summariesCreated: 0,
    factsLinked: 0,
    rejected: 0,
  };
  const { baseHalfLifeDays, now } = opts;

  const unparented = facts.filter(
    (f) => isExtractedFact(f) && !f.dagParentId && !staysForReview(f),
  );
  // Caps model calls, not successes; facts left unparented are clustered by the next sleep.
  let callsLeft = opts.cap ?? DEFAULT_SUMMARY_CAP;

  for (const [, tenantFacts] of partitionFactsByTenant(unparented)) {
    const home: PartitionHome = {
      tenantId: tenantFacts[0].tenantId,
      scope: derivationScope(tenantFacts[0].scope),
      originProject: tenantFacts[0].originProject,
      baseHalfLifeDays,
      now,
    };
    const clusters = clusterFacts(tenantFacts);
    const eligibleClusters = clusters.filter((c) => c.members.length >= MIN_SUMMARY_MEMBERS);
    result.candidateClusters += eligibleClusters.length;

    for (const cluster of eligibleClusters) {
      if (callsLeft-- <= 0) break;
      await summarizeCluster(store, { cluster, home, opts, result });
    }
  }

  return result;
}

export interface DagRebuildResult {
  attempted: number; // summaries we tried (<= cap)
  rebuilt: number; // successful regenerations
  rebuiltIds: string[]; // the summaries that got new text
  refused: number; // tombstone-hit refusals: dirty cleared, content NOT written
  zeroChildSkipped: number; // dirty-cleared without LLM (descendants all gone)
  failed: number; // LLM null, fetch error, or applyRebuildResult throw
  capped: boolean; // true if queue had more than cap entries
  /** Dirty summaries left out of this pass because their hold had not ended; none of them was
   * attempted, so none is in `attempted` or `failed`. */
  held: number;
}

/** One failed rebuild of this pass, as the store keeps it toward the summary's hold. */
type CountedFailure = Parameters<NonNullable<Consolidation['noteRebuildFailures']>>[0][number];

/** Regenerate one dirty summary from its children and tally the outcome; throws reach the
 * caller's isolation. */
interface RebuildOneSummaryOptions {
  store: DagStore;
  summary: MemoryEntry;
  opts: DagSummaryOptions & { now: Date };
  result: DagRebuildResult;
  preloaded: readonly MemoryEntry[];
  /** The new content of each summary rebuilt earlier in this drain, by id. */
  rebuiltContent: Map<string, string>;
  /** The failures in a row stored for this summary before this attempt. */
  failures: number;
  /** The failures of this pass that count toward a hold, noted once when the pass ends. */
  counted: CountedFailure[];
}

async function rebuildOneSummary(options: RebuildOneSummaryOptions): Promise<void> {
  const { store, summary, opts, result, preloaded, rebuiltContent, counted } = options;
  // A child rebuilt earlier in this drain was loaded before its rebuild, so it takes the content
  // that rebuild wrote.
  const children = preloaded.map((c) => {
    const content = rebuiltContent.get(c.id);
    return content === undefined ? c : { ...c, content };
  });

  if (children.length === 0) {
    await clearZeroChildSummary(store, summary, result, opts.now);
    return;
  }

  const { text: newContent, providerFailed } = await regenerate(summary, children, opts);

  if (!newContent) {
    // Left dirty for the next cycle. A provider failure says nothing about this summary, so only
    // a content failure counts toward its hold.
    result.failed++;
    if (!providerFailed) counted.push(nextFailure(options));
    return;
  }

  const childCreatedAts = children.map((c) => c.created).sort();
  const { changed, refused } = await applyRebuild(store, summary, {
    content: newContent,
    descendantCount: children.length,
    earliestAt: childCreatedAts[0],
    latestAt: childCreatedAts[childCreatedAts.length - 1],
    bumpRebuildCount: true,
    zeroChildren: false,
    actor: 'sleep',
    now: opts.now,
  });
  if (refused) {
    result.refused++;
  } else if (changed) {
    result.rebuilt++;
    result.rebuiltIds.push(summary.id);
    rebuiltContent.set(summary.id, newContent);
  }
  // changed=false (refused also false) → race lost; not failure, not success, silently skip
}

/** The model's new text for a summary, and whether the model call itself failed. */
async function regenerate(
  summary: MemoryEntry,
  children: readonly MemoryEntry[],
  opts: DagSummaryOptions,
): Promise<{ text: string | null; providerFailed: boolean }> {
  let providerFailed = false;
  const text = await generateDagSummary(
    summaryLabel(summary),
    children.map((c) => c.content),
    {
      ...opts,
      onError: (msg: string, failure?: LlmFailure) => {
        if (failure) providerFailed = true;
        opts.onError?.(msg, failure);
      },
    },
  );
  return { text, providerFailed };
}

/** The summary's failure count after one more content failure, with the hold that count earns. */
function nextFailure({ summary, failures, opts }: RebuildOneSummaryOptions): CountedFailure {
  return {
    id: summary.id,
    tenantId: summary.tenantId,
    priorFailures: failures,
    failures: failures + 1,
    retryAfter: rebuildRetryAfter(failures + 1, opts.now),
  };
}

/** Zero-child case: clear dirty + zero counts, no LLM call, no rebuild_count bump. */
async function clearZeroChildSummary(
  store: DagStore,
  summary: MemoryEntry,
  result: DagRebuildResult,
  now: Date,
): Promise<void> {
  const { changed } = await applyRebuild(store, summary, {
    content: summary.content,
    descendantCount: 0,
    earliestAt: null,
    latestAt: null,
    bumpRebuildCount: false,
    zeroChildren: true,
    actor: 'sleep',
    now,
  });
  if (changed) result.zeroChildSkipped++;
  // changed=false means race lost or row vanished: skip silently. `refused` is always false here, as only new content
  // is checked against the tombstones.
}

// Derive label from summary's existing entity tags (mirrors clusterFacts)
function summaryLabel(summary: MemoryEntry): string {
  const entityTags = summary.tags.filter((t) => t.startsWith('speaker:') || t.startsWith('topic:'));
  return entityTags.length > 0
    ? entityTags.map((t) => t.split(':')[1]).join(': ')
    : truncateCodePointSafe(summary.content, SUMMARY_FALLBACK_CHARS);
}

/** Sleep-cycle phase draining the dirty L2 summary queue; one throwing rebuild does not abort
 * the rest. A concurrent sleep's second writer gets changed=false (UPDATE requires
 * summary_dirty=1) and is skipped silently; a tombstone hit counts as `refused`. */
export async function rebuildDirtySummaries(
  store: DagStore,
  opts: DagSummaryOptions & { cap?: number; now: Date },
): Promise<DagRebuildResult> {
  const cap = opts.cap ?? DEFAULT_SUMMARY_CAP;
  const {
    summaries: queue,
    more,
    held,
  } = await store.consolidation.dirtySummaries(cap, opts.now.toISOString());

  const result: DagRebuildResult = {
    attempted: queue.length,
    rebuilt: 0,
    rebuiltIds: [],
    refused: 0,
    zeroChildSkipped: 0,
    failed: 0,
    capped: more,
    held: held ?? 0,
  };

  const rebuiltContent = new Map<string, string>();
  const counted: CountedFailure[] = [];
  for (const [index, { summary, children, failures }] of queue.entries()) {
    // Yield the macrotask queue every 25 summaries: each iteration is synchronous store work, so a
    // batch of up to 1000 would starve timers and IPC (server keep-alives, Vitest's birpc
    // heartbeat).
    if (index > 0 && index % 25 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    await rebuildIsolated({
      store,
      summary,
      opts,
      result,
      preloaded: children,
      rebuiltContent,
      failures: failures ?? 0,
      counted,
    });
  }
  await noteFailedRebuilds(store, counted);

  return result;
}

/** Stores the pass's counted failures in one call. A store without the method keeps no holds,
 * and a note that fails only leaves them uncounted: the next failure counts. */
async function noteFailedRebuilds(
  store: DagStore,
  counted: readonly CountedFailure[],
): Promise<void> {
  if (counted.length === 0) return;
  try {
    await store.consolidation.noteRebuildFailures?.(counted);
  } catch (err) {
    log.warn(
      `rebuildDirtySummaries: noting ${counted.length} failed rebuilds failed: ${errorMessage(err)}`,
      errorFields(err),
    );
  }
}

async function rebuildIsolated(options: RebuildOneSummaryOptions): Promise<void> {
  const { summary, result, counted } = options;
  try {
    await rebuildOneSummary(options);
  } catch (err) {
    // A throw counts toward the hold: it mostly follows a paid model call, and one that repeats on
    // this row would otherwise cost a call every sleep.
    result.failed++;
    counted.push(nextFailure(options));
    log.error(
      `rebuildDirtySummaries: summary ${summary.id} (tenant ${summary.tenantId}) failed: ${errorMessage(err)}`,
      errorFields(err),
    );
  }
}

export interface EntityProfilesBuildResult {
  candidateClusters: number;
  profilesCreated: number;
  l2sLinked: number;
  // Lets operators see LLM null / rate-limit / 401 failures (parity with DagRebuildResult.failed).
  failed: number;
  /** Clusters skipped because the profile matched a rejected value. Kept apart from `failed`: a tombstone hit is a
   *  deliberate refusal, not an error. */
  rejected: number;
}

/** The L3 profile entry for one cluster of L2 summaries. */
function createProfileEntry(
  summary: string,
  cluster: FactCluster,
  home: PartitionHome,
): MemoryEntry {
  const memberCreatedAts = cluster.members.map((m) => m.created).sort();
  const nowIso = home.now.toISOString();
  const profileEntry = createMemory(
    summary,
    {
      layer: Layer.Semantic,
      tags: [
        ...cluster.entityTags,
        ...neverAutoShareTags(cluster.members),
        ...untrustedMarks(cluster.members),
        'dag-entity-profile',
      ],
      confidence: 'inferred',
      dagLevel: DAG_LEVEL.entity,
      tenantId: home.tenantId,
      scope: home.scope,
      baseHalfLifeDays: home.baseHalfLifeDays,
    },
    home.now,
  );
  profileEntry.originProject = home.originProject;
  profileEntry.descendantCount = cluster.members.length;
  profileEntry.earliestAt = memberCreatedAts[0];
  profileEntry.latestAt = memberCreatedAts[memberCreatedAts.length - 1];
  profileEntry.dagLevel3BuiltAt = nowIso;
  return profileEntry;
}

interface ProfileClusterOptions {
  readonly cluster: FactCluster;
  readonly home: PartitionHome;
  readonly opts: DagSummaryOptions;
  readonly result: EntityProfilesBuildResult;
}

/** Profile one eligible cluster of L2s, write it, then re-link the L2s under it. */
async function profileCluster(
  store: DagStore,
  { cluster, home, opts, result }: ProfileClusterOptions,
): Promise<void> {
  const summary = await generateDagSummary(
    cluster.label,
    cluster.members.map((m) => m.content),
    opts,
  );
  if (!summary) {
    result.failed++;
    return;
  }

  const members = await liveMembers(store, cluster.members);
  // The model read every member, so its text may quote one that is gone now.
  if (members.length !== cluster.members.length) return;
  const profileEntry = createProfileEntry(summary, { ...cluster, members }, home);
  // A refused profile skips only this cluster; the re-linking below never runs for it.
  try {
    await store.entryWrites.writeEntry({ entry: profileEntry, actor: CLI_ACTOR });
  } catch (err) {
    if (err instanceof RejectedValueError) {
      result.rejected++;
      log.warn(
        `buildEntityProfiles: cluster "${cluster.label}" skipped: profile matches a rejected value`,
        errorFields(err),
      );
      return;
    }
    throw err;
  }
  result.profilesCreated++;

  const linked = members.map((member) => ({ ...member, dagParentId: profileEntry.id }));
  await store.lessonWrites.writeTogether(linked);
  result.l2sLinked += linked.length;
  await settleFreshSummary(store, profileEntry, 'buildEntityProfiles', 'buildEntityProfiles-clean');
}

/** Build L3 entity profiles by clustering L2 summaries sharing entity tags (2+ L2s per entity).
 * Each L2 link write marks the new L3 dirty, so clear it or the same cycle re-rebuilds it. */
export async function buildEntityProfiles(
  store: DagStore,
  l2Summaries: MemoryEntry[],
  opts: DagBuildOptions,
): Promise<EntityProfilesBuildResult> {
  const result: EntityProfilesBuildResult = {
    candidateClusters: 0,
    profilesCreated: 0,
    l2sLinked: 0,
    failed: 0,
    rejected: 0,
  };
  const { baseHalfLifeDays, now } = opts;

  // Only L2 with no L3 parent yet (avoid re-clustering already-profiled L2s).
  const unparented = l2Summaries.filter(
    (s) => s.dagLevel === DAG_LEVEL.topic && !s.dagParentId && !staysForReview(s),
  );

  for (const [, tenantL2s] of partitionFactsByTenant(unparented)) {
    const home: PartitionHome = {
      tenantId: tenantL2s[0].tenantId,
      scope: derivationScope(tenantL2s[0].scope),
      originProject: tenantL2s[0].originProject,
      baseHalfLifeDays,
      now,
    };
    const clusters = clusterFacts(tenantL2s);
    const eligible = clusters.filter((c) => c.members.length >= MIN_PROFILE_MEMBERS);
    result.candidateClusters += eligible.length;

    for (const cluster of eligible) {
      await profileCluster(store, { cluster, home, opts, result });
    }
  }

  return result;
}
