import { MemoryEntry, Layer, createMemory } from '../../base/memory/entry.js';
import { untrustedField } from '../../domain/trust/instruction-detect.js';
import { calculateStrength } from '../../base/memory/strength.js';
import { tokenize } from '../../base/util/tokenize.js';
import { overlapPartners } from './overlap-index.js';
import { compareEntryIdentity } from '../../base/rank/compare.js';
import { duplicateKey, heldTexts, mergedHeader, mergedText } from '../../base/util/same-text.js';
import {
  MERGE_SOURCE_HALF_LIFE_FACTOR,
  isRetired,
  successorAfterRetirement,
} from '../../base/memory/merged-row.js';
import { rejectionDigest } from '../../base/records/rejection-digest.js';
import { mergeReason } from '../../base/records/review-kind.js';
import { CLI_ACTOR } from '../../base/scope/actor.js';
import { quarantineScopeFor, sourcedReviewWriterOf } from '../trust/quarantine.js';
import {
  CLOSED_SCOPE,
  derivationScope,
  derivationPartitionKey,
  isPersonalScope,
} from '../../base/scope/recall-scope.js';
import { INSTRUCTION_LIKE_TAG, instructionIn } from '../trust/instruction-detect.js';
import { keptAsWritten, recordPhaseFailure, type SleepRun } from './run.js';
import { isReusable } from '../../base/memory/memory-quality.js';
import { isSuperseded } from '../../base/memory/liveness.js';
import { staysForReview } from '../../base/memory/keep-rules.js';
import { oldestSavedAt } from '../../base/memory/saved-day.js';
import { truncateCodePointSafe } from '../../base/util/limits.js';

const MERGE_OVERLAP_THRESHOLD = 0.35; // Jaccard similarity for "related"
const MERGE_MIN_CLUSTER = 2; // minimum cluster size to merge
// with MERGE_MAX_CHARS, keeps a merged row near 500 tokens, a third of the 1,500-token context
// budget
const MERGE_MAX_SOURCES = 5;
/** Characters of merged text the detail line quotes. */
const MERGE_DETAIL_PREVIEW_CHARS = 60;
/** Characters of each source line the legacy merge format kept as a bullet. */
const LEGACY_BULLET_CHARS = 120;
const MERGE_MAX_CHARS = 2000; // total source text; sources past either cap stay unmerged and keep their half-life
// deriveHalfLife grants its high-fit bonus only above 0.7, so a rollup at 0.7 gets none.
const MERGED_SCHEMA_FIT = 0.7;

export async function retireHeldTexts(run: SleepRun): Promise<void> {
  const { survivors } = run;
  // Only a merged row can hold a retired text, so only those are kept, by place, while the rest
  // page past.
  const held: Array<readonly [number, string]> = [];
  for await (const [index, row] of survivors.indexed()) {
    if (row.source === 'consolidation' && !isSuperseded(row) && run.retirable(row)) {
      held.push([index, row.id]);
    }
  }
  // From the last place back, so dropping a survivor never moves one still to come.
  for (let end = held.length; end > 0; end -= run.rows.pageRows) {
    const page = held.slice(Math.max(0, end - run.rows.pageRows), end);
    const rows = new Map(
      (await survivors.get(page.map(([, id]) => id))).map((row) => [row.id, row]),
    );
    // Sources come from the store, as the loaded rows did, never from a pass's pending changes.
    const parentIds = [...new Set([...rows.values()].flatMap((r) => r.parents))];
    const sources = new Map((await run.rows.read(parentIds)).map((s) => [s.id, s]));
    const rejected = await rejectedAmongPage(run, [...rows.values()], sources);
    for (const [index, id] of [...page].reverse()) {
      const row = rows.get(id);
      if (row) retireHeldText({ run, index, row, sources, rejected });
    }
  }
}

interface RetireHeldTextOptions {
  readonly run: SleepRun;
  readonly index: number;
  readonly row: MemoryEntry;
  readonly sources: ReadonlyMap<string, MemoryEntry>;
  readonly rejected: ReadonlyMap<string, ReadonlySet<string>>;
}

function retireHeldText({ run, index, row, sources, rejected }: RetireHeldTextOptions): void {
  const digests = rejected.get(row.tenantId);
  const successor = successorAfterRetirement(
    row,
    sources,
    (text) => digests?.has(rejectionDigest(text)) === true,
  );
  if (successor === undefined) return;
  run.result.events.push({
    kind: 'retiredText',
    id: row.id,
    successorId: successor ? successor.id : null,
  });
  if (run.dryRun) return;
  run.pendingDeletes.push(row.id);
  run.units.push(successor ? [row.id, successor.id] : [row.id]);
  if (successor) run.pendingWrites.push(successor);
  run.survivors.replaceAt(index, successor);
}

/** The texts the retirement check asks about, the row's own and its live sources'. */
function askedTexts(row: MemoryEntry, sources: ReadonlyMap<string, MemoryEntry>): string[] {
  if (row.source !== 'consolidation' || isSuperseded(row)) return [];
  const live = row.parents.flatMap((id) => {
    const source = sources.get(id);
    return source && !isSuperseded(source) ? [source.content] : [];
  });
  return [...new Set([...live, ...heldTexts(row)])];
}

/** Per tenant, the digests of the page's asked texts that tenant rejected: one read per tenant,
 * not one per text. */
async function rejectedAmongPage(
  run: SleepRun,
  rows: readonly MemoryEntry[],
  sources: ReadonlyMap<string, MemoryEntry>,
): Promise<Map<string, ReadonlySet<string>>> {
  const asked = new Map<string, string[]>();
  for (const row of rows) {
    const digests = asked.get(row.tenantId) ?? [];
    digests.push(...askedTexts(row, sources).map(rejectionDigest));
    asked.set(row.tenantId, digests);
  }
  const rejected = new Map<string, ReadonlySet<string>>();
  for (const [tenantId, digests] of asked) {
    rejected.set(tenantId, await run.tombstones.rejectedAmong(tenantId, digests));
  }
  return rejected;
}

/** The tenant, scope and origin every row merged out of one partition inherits. */
interface MergePartition {
  tenantId: string;
  scope: ReturnType<typeof derivationScope>;
  origin: MemoryEntry['originProject'];
}

/** One partition's merge candidates, with the token set and length of each: all the overlap join
 * reads. */
interface MergeBucket {
  partition: MergePartition;
  ids: string[];
  digests: string[];
  lengths: number[];
  sets: Set<string>[];
}

/** One text in one merge partition. */
const textIn = (partition: string, e: MemoryEntry): string =>
  `${partition}\u0000${duplicateKey(e.content)}`;

const partitionOf = (e: MemoryEntry): string =>
  derivationPartitionKey(e.tenantId, e.scope, e.originProject);

/** The texts a person vouched for, by partition. */
async function verifiedTexts(run: SleepRun): Promise<ReadonlySet<string>> {
  const texts = new Set<string>();
  for await (const e of run.survivors.rows()) {
    if (e.confidence === 'verified' && !isRetired(e)) texts.add(textIn(partitionOf(e), e));
  }
  return texts;
}

/** The bucket a candidate merges in; null keeps it out of every merge. */
function mergeKey(e: MemoryEntry, vouched: ReadonlySet<string>): string | null {
  const partition = partitionOf(e);
  // A join reads as one note, so what a person vouched for never joins what nobody did.
  if (e.confidence === 'verified') return `${partition}\u0000v`;
  // Joined here, a copy of a verified note would hide that note behind whatever the copy joins.
  return vouched.has(textIn(partition, e)) ? null : partition;
}

/** The episodic survivors a merge may consume, grouped by the partition and trust their merged
 * row would come from. */
async function partitionMergeCandidates(run: SleepRun): Promise<Map<string, MergeBucket>> {
  const alreadyMergedIds = new Set<string>();
  for await (const e of run.survivors.rows()) {
    // No reader sees a closed note, so its sources need a new one under their own scope.
    if (e.scope !== CLOSED_SCOPE) for (const id of e.parents) alreadyMergedIds.add(id);
  }

  // Partition BEFORE the overlap loop so a cluster can never span tenants and merge cross-tenant
  // content. Map keeps insertion order, so a single-tenant store gets one partition in the original
  // order.
  const buckets = new Map<string, MergeBucket>();
  const vouched = await verifiedTexts(run);
  for await (const e of run.survivors.rows()) {
    const candidate =
      e.layer === Layer.Episodic &&
      !isRetired(e) &&
      // What is made from a closed row is closed too, so no sleep would ever count it as done.
      e.scope !== CLOSED_SCOPE &&
      !keptAsWritten(e) &&
      !alreadyMergedIds.has(e.id) &&
      !e.pinned && // a pin merged with a look-alike would read as one of two values
      !e.leadIn && // a merged row holds content only, so merging would drop the lead-in
      !staysForReview(e) &&
      isReusable(e);
    const tokens = candidate ? tokenize(e.content) : [];
    // Two empty token sets overlap 1, so tokenless text would merge with any other.
    if (tokens.length === 0) continue;
    const key = mergeKey(e, vouched);
    if (key === null) continue;
    let bucket = buckets.get(key);
    if (!bucket) {
      const partition = {
        tenantId: e.tenantId,
        scope: derivationScope(e.scope),
        origin: e.originProject,
      };
      buckets.set(key, (bucket = { partition, ids: [], digests: [], lengths: [], sets: [] }));
    }
    bucket.ids.push(e.id);
    bucket.digests.push(rejectionDigest(e.content));
    bucket.lengths.push(e.content.length);
    bucket.sets.push(new Set(tokens));
  }
  return buckets;
}

/** Candidates whose own text is rejected: the next sleep would take it out of a merge again. */
async function rejectedCandidates(run: SleepRun, bucket: MergeBucket): Promise<string[]> {
  const { partition, ids, digests } = bucket;
  const rejected = await run.tombstones.rejectedAmong(partition.tenantId, digests);
  return ids.filter((_, i) => rejected.has(digests[i]));
}

/** Returns how many clusters were skipped because their merged text matches a rejected value. */
export async function mergePass(run: SleepRun): Promise<number> {
  const used = new Set<string>();
  // The rejection guard reuses the run's tombstone checks; a dry run reads them too, so it counts a
  // refused cluster as refused though it never reaches batchWriteAndDelete's guard bypass.
  let mergesSkippedRejected = 0;
  for (const bucket of (await partitionMergeCandidates(run)).values()) {
    const { ids, lengths } = bucket;
    for (const id of await rejectedCandidates(run, bucket)) used.add(id);
    const partnersOf = overlapPartners(bucket.sets, MERGE_OVERLAP_THRESHOLD);
    for (let i = 0; i < ids.length; i++) {
      if (used.has(ids[i]) || lengths[i] > MERGE_MAX_CHARS) continue;
      const related = [i, ...partnersOf(i).filter((j) => !used.has(ids[j]))];

      const cluster: number[] = [];
      let clusterChars = 0;
      for (const k of related) {
        if (cluster.length === MERGE_MAX_SOURCES || clusterChars + lengths[k] > MERGE_MAX_CHARS) {
          continue;
        }
        cluster.push(k);
        clusterChars += lengths[k];
      }

      if (cluster.length < MERGE_MIN_CLUSTER) continue;
      const relatedRows = await run.survivors.get(related.map((k) => ids[k]));
      const clusterIds = new Set(cluster.map((k) => ids[k]));
      const clusterRows = relatedRows.filter((e) => clusterIds.has(e.id));
      // Copies of one text are the duplicate pass's work: a merge would hide a mark on one of them.
      if (new Set(clusterRows.map((e) => duplicateKey(e.content))).size === 1) {
        for (const id of clusterIds) used.add(id);
        continue;
      }
      if (
        !(await mergeCluster({
          run,
          partition: bucket.partition,
          cluster: clusterRows,
          related: relatedRows,
          used,
        }))
      ) {
        mergesSkippedRejected++;
      }
    }
  }
  return mergesSkippedRejected;
}

interface MergeClusterOptions {
  readonly run: SleepRun;
  readonly partition: MergePartition;
  readonly cluster: MemoryEntry[];
  readonly related: MemoryEntry[];
  readonly used: Set<string>;
}

/** Merges one cluster into a semantic row; returns false when a tombstone refuses the merged
 * text. */
async function mergeCluster({
  run,
  partition,
  cluster,
  related,
  used,
}: MergeClusterOptions): Promise<boolean> {
  const { result, dryRun } = run;
  const mergedContent = mergeContents(cluster);

  // Build the semantic entry FIRST (createMemory is cheap and pure) so the tombstone check below
  // runs under the partition's tenant, the one every cluster member shares and the row will land
  // in. A dry run builds it too, so it refuses the cluster a real run would.
  const semantic = semanticSummary(mergedContent, cluster, partition, run);

  if (await mergeRejected({ run, semantic, cluster, related, used })) return false;

  for (const e of cluster) used.add(e.id);
  if (run.config.review.enabled) {
    // A personal merge has no reviewer but its owner, so it is neither made nor held.
    if (!isPersonalScope(partition.scope)) await holdMerge(run, semantic, cluster.length);
    return true;
  }
  result.merged += cluster.length;
  result.semanticCreated++;

  result.events.push({
    kind: 'merged',
    count: cluster.length,
    preview: truncateCodePointSafe(mergedContent, MERGE_DETAIL_PREVIEW_CHARS),
    ...untrustedField(semantic.tags),
  });

  if (!dryRun) {
    run.pendingWrites.push(semantic);
    run.units.push([semantic.id, ...cluster.map((e) => e.id)]);

    // Scale half_life_days so merged sources decay sooner but stay recoverable; ranking is
    // unchanged on purpose (demoting children regresses QA).
    await demoteMergedSources(run, cluster);
  }
  return true;
}

/** The merge as a held row with its review record; its sources fade when a person accepts it. */
async function holdMerge(run: SleepRun, semantic: MemoryEntry, count: number): Promise<void> {
  const writer = sourcedReviewWriterOf(run.store);
  if (!writer) {
    if (!run.result.phaseFailures.some((f) => f.phase === 'merge hold')) {
      recordPhaseFailure(run.result, 'merge hold', new Error('this store cannot hold a merge'));
    }
    return;
  }
  if (!run.dryRun) {
    try {
      await writer.writeConnectorEntry({
        entry: { ...semantic, scope: quarantineScopeFor(semantic.scope) },
        actor: CLI_ACTOR,
        quarantine: { originalScope: semantic.scope ?? null, reason: mergeReason(count) },
      });
    } catch (err) {
      recordPhaseFailure(run.result, 'merge hold', err);
      return;
    }
  }
  run.result.events.push({ kind: 'mergeHeld', count });
}

function semanticSummary(
  mergedContent: string,
  cluster: MemoryEntry[],
  partition: MergePartition,
  run: Pick<SleepRun, 'config' | 'now'>,
): MemoryEntry {
  const allTags = mergedTags(mergedContent, cluster, partition.scope);
  const maxValence = pickStrongestValence(cluster);
  // A chat does not get its own notes back, merged ones included.
  const [first] = cluster;
  const oneChat = cluster.every((e) => e.sourceSessionId === first.sourceSessionId);
  return {
    ...createMemory(
      mergedContent,
      {
        layer: Layer.Semantic,
        tags: allTags,
        emotionalValence: maxValence,
        schemaFit: MERGED_SCHEMA_FIT,
        source: 'consolidation',
        confidence: 'inferred',
        tenantId: partition.tenantId,
        scope: partition.scope,
        baseHalfLifeDays: run.config.defaultHalfLifeDays,
      },
      run.now,
    ),
    originProject: partition.origin,
    parents: cluster.map((e) => e.id),
    sourceSessionId: oneChat ? first.sourceSessionId : null,
    earliestAt: oldestSavedAt(
      cluster.map((e) => e.id),
      cluster,
    ),
  };
}

/** The sources' tags, plus the frame mark when the merged text is flagged; a personal scope is not screened, as a
 * personal write is not. */
function mergedTags(
  mergedContent: string,
  cluster: readonly MemoryEntry[],
  scope: MergePartition['scope'],
): string[] {
  const tags = Array.from(new Set(cluster.flatMap((e) => e.tags))).sort();
  if (isPersonalScope(scope) || tags.includes(INSTRUCTION_LIKE_TAG)) return tags;
  // The merged tags and contents can form a pattern no source row holds.
  return instructionIn({ content: mergedContent }, tags).flagged
    ? [...tags, INSTRUCTION_LIKE_TAG].sort()
    : tags;
}

/** The later conflict check reads the survivors, so it sees the post-demotion half-life. */
async function demoteMergedSources(run: SleepRun, cluster: MemoryEntry[]): Promise<void> {
  const demoted = cluster.map((e) => {
    const row = {
      ...e,
      halfLifeDays: Math.max(1, Math.floor(e.halfLifeDays * MERGE_SOURCE_HALF_LIFE_FACTOR)),
    };
    return { ...row, strength: calculateStrength(row, run.now, run.strength, run.decayOpts) };
  });
  await run.survivors.set(demoted);
  for (const e of demoted) run.pendingWrites.push(e);
}

interface MergeRejectedOptions {
  readonly run: SleepRun;
  readonly semantic: MemoryEntry;
  readonly cluster: MemoryEntry[];
  readonly related: MemoryEntry[];
  readonly used: Set<string>;
}

// mergeContents is deterministic, so a rollup a human already rejected would regenerate each cycle
// and batchWriteAndDelete's guard bypass would re-assert it; this producer-side check makes that
// bypass safe. A hit skips the whole cluster (no demote, no delete) so a later sleep can retry.
async function mergeRejected({
  run,
  semantic,
  cluster,
  related,
  used,
}: MergeRejectedOptions): Promise<boolean> {
  const { tombstones } = run;
  const newDigest = rejectionDigest(semantic.content);
  // tombstones from older releases hold this format's digest
  const oldDigest = rejectionDigest(legacyMergeContents(related));
  const newHit = await tombstones.find(semantic.tenantId, newDigest);
  const tombstone = newHit ?? (await tombstones.find(semantic.tenantId, oldDigest));
  const mergeDigest = newHit ? newDigest : oldDigest;
  if (!tombstone) return false;
  // Still mark used: these members are not re-tried against a different cluster in this pass; the
  // next sleep re-clusters them fresh. the old format digested the uncapped list, so rows past the
  // cap were rejected too
  const rejected = newHit ? cluster : related;
  for (const e of rejected) used.add(e.id);
  await tombstones.auditOrCount({
    tenantId: semantic.tenantId,
    actor: 'sleep',
    op: 'reject_refusal',
    metadata: {
      digest: mergeDigest,
      reason: tombstone.reason,
      sourceIds: rejected.map((e) => e.id),
    },
  });
  return true;
}

function mergeContents(entries: MemoryEntry[]): string {
  // Each distinct text goes in once and in full (the merge demotes every source), one bullet with
  // its lines indented, so heldTextKeys can read it back. Newest first says which version is
  // current; compareEntryIdentity settles ties, so the row and its rejection digest depend only on
  // the sources.
  const sorted = [...entries].sort(
    (a, b) => Date.parse(b.created) - Date.parse(a.created) || compareEntryIdentity(a, b),
  );
  const texts = new Map<string, string>();
  for (const e of sorted) {
    if (!texts.has(duplicateKey(e.content))) texts.set(duplicateKey(e.content), e.content);
  }
  return mergedText(mergedHeader(entries.length), [...texts.values()]);
}

function legacyMergeContents(entries: MemoryEntry[]): string {
  // The old format dropped text, so it is only ever digested to match rejections recorded against
  // it, never written.
  const sorted = [...entries].sort(
    (a, b) => b.content.length - a.content.length || compareEntryIdentity(a, b),
  );
  if (entries.length === 2) {
    return `[Consolidated from ${entries.length} related memories]\n\n${sorted[0].content}`;
  }
  const bullets = sorted
    .map((e) => `- ${e.content.split('\n')[0].slice(0, LEGACY_BULLET_CHARS)}`)
    .join('\n');
  return `[Consolidated pattern from ${entries.length} related memories]\n\n${bullets}`;
}

function pickStrongestValence(entries: MemoryEntry[]): MemoryEntry['emotionalValence'] {
  const order = ['critical', 'negative', 'positive', 'neutral'] as const;
  for (const v of order) {
    if (entries.some((e) => e.emotionalValence === v)) return v;
  }
  return 'neutral';
}
