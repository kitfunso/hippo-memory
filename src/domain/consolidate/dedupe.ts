/**
 * Store-level dedup: same text apart from spacing, keeping the stronger copy; split out so
 * `api.sleep` can dedupe without cli -> api imports. Survivor order is total and tenant-scoped:
 * current before stale, strength bucket, retrievalCount, then compareEntryIdentity; raw and
 * superseded rows are not candidates.
 */

import { untrustedKind, type UntrustedKind } from '../../domain/trust/instruction-detect.js';
import { textOverlap } from '../../base/util/tokenize.js';
import { compareEntryIdentity } from '../../base/rank/compare.js';
import { canAutoDelete } from '../../base/memory/keep-rules.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { derivationPartitionKey } from '../../base/scope/recall-scope.js';
import { duplicateKey, identityText } from '../../base/util/same-text.js';
import type { StoreWith } from '../../base/ports/store.js';
import { CLI_ACTOR } from '../../base/scope/actor.js';
import { isSuperseded } from '../../base/memory/liveness.js';

export interface DedupPair {
  kept: string;
  keptContent: string;
  keptLayer: string;
  keptStrength: number;
  removed: string;
  removedContent: string;
  removedLayer: string;
  removedStrength: number;
  similarity: number;
  /** Set on an untrusted side, so a text reader frames its preview. */
  keptUntrusted?: UntrustedKind;
  removedUntrusted?: UntrustedKind;
}

/** Result of `deduplicateStore`: how many entries were removed, and the kept/removed pairs. */
export interface DedupResult {
  removed: number;
  pairs: DedupPair[];
}

/**
 * Quantization step for strength-tie comparisons: the 0.01 epsilon applied by rounding instead of
 * an abs-diff threshold, so the tiebreak is transitive.
 */
const STRENGTH_TIE_EPSILON = 0.01;

/**
 * Quantize strength to an integer bucket so ties are a true equivalence relation (equal iff same
 * multiple of `STRENGTH_TIE_EPSILON`). Non-finite input maps to 0: a NaN bucket would make the
 * comparator return NaN and break the total order. */
export function strengthTieKey(strength: number | null | undefined): number {
  const s = strength ?? 0;
  return Number.isFinite(s) ? Math.round(s / STRENGTH_TIE_EPSILON) : 0;
}

/** What the survivor order and a pair read of a row: a scan holds these, never the row itself. */
interface DedupRow {
  readonly id: string;
  readonly content: string;
  readonly layer: MemoryEntry['layer'];
  readonly strength: number;
  readonly retrievalCount: number;
  readonly tags: readonly string[];
  readonly source: string;
  /** Good outcome marks less the bad ones. */
  readonly marks: number;
  /** A replace or an invalidation took this copy out of date. */
  readonly stale: boolean;
  /** canAutoDelete's answer; whether the row backs an object is asked once, for the losers only. */
  readonly deletable: boolean;
}

function dedupRow(entry: MemoryEntry): DedupRow {
  const { id, content, layer, strength, retrievalCount, tags, source } = entry;
  return {
    id,
    content,
    layer,
    strength,
    retrievalCount,
    tags,
    source,
    marks: (entry.outcomePositive ?? 0) - (entry.outcomeNegative ?? 0),
    stale: entry.confidence === 'stale',
    deletable: canAutoDelete(entry),
  };
}

/** The v1.26.3 survivor total order behind a current copy: strength bucket desc, then retrievalCount
 * desc, then compareEntryIdentity. */
function survivorOrder(a: DedupRow, b: DedupRow): number {
  if (a.stale !== b.stale) return a.stale ? 1 : -1;
  const bucketDiff = strengthTieKey(b.strength) - strengthTieKey(a.strength);
  if (bucketDiff !== 0) return bucketDiff;
  const retrievalDiff = b.retrievalCount - a.retrievalCount;
  if (retrievalDiff !== 0) return retrievalDiff;
  return compareEntryIdentity(a, b);
}

function sideMarks(kept: DedupRow, dropped: DedupRow) {
  const keptKind = untrustedKind(kept.tags);
  const removedKind = untrustedKind(dropped.tags);
  return {
    ...(keptKind && { keptUntrusted: keptKind }),
    ...(removedKind && { removedUntrusted: removedKind }),
  };
}

function dedupPair(kept: DedupRow, dropped: DedupRow): DedupPair {
  return {
    kept: kept.id,
    keptContent: kept.content,
    keptLayer: kept.layer,
    keptStrength: kept.strength ?? 0,
    removed: dropped.id,
    removedContent: dropped.content,
    removedLayer: dropped.layer,
    removedStrength: dropped.strength ?? 0,
    similarity: textOverlap(kept.content, dropped.content),
    ...sideMarks(kept, dropped),
  };
}

/** One partition's same-text groups by owner and duplicateKey. */
type PartitionGroups = Map<string, DedupRow[]>;

/** A group's survivor, and the rows behind it that may go. */
interface SettledGroup {
  readonly survivor: DedupRow;
  readonly losers: readonly DedupRow[];
}

function settle(group: readonly DedupRow[]): SettledGroup {
  const [best, ...rest] = [...group].sort(survivorOrder);
  // A bad mark speaks for the text, so an unmarked copy must not outlive it at full strength. A copy
  // that a person marked good since answers it. A copy that no pass may delete keeps its mark anyway.
  const wrong = group.some((row) => row.marks > 0)
    ? undefined
    : rest.find((row) => row.marks < 0 && row.deletable);
  const survivor = wrong && best.marks === 0 && wrong.stale === best.stale ? wrong : best;
  return { survivor, losers: [best, ...rest].filter((row) => row !== survivor && row.deletable) };
}

/** One partition's pairs in a sorted pass's order: groups by their survivor's rank, each group's
 * losers by rank; a loser backing an object stays. */
function partitionPairs(groups: PartitionGroups, backing: ReadonlySet<string>): DedupPair[] {
  return [...groups.values()]
    .map(settle)
    .sort((a, b) => survivorOrder(a.survivor, b.survivor))
    .flatMap(({ survivor, losers }) =>
      losers.filter((loser) => !backing.has(loser.id)).map((loser) => dedupPair(survivor, loser)),
    );
}

/** The rows duplicateCandidates selects, picked from pages of every row. */
const isCurrentDistilled = (e: MemoryEntry): boolean =>
  (e.kind ?? 'distilled') === 'distilled' && !isSuperseded(e);

type Partitions = Map<string, PartitionGroups>;

/** Pages of rows, held now or read a page at a time from the store. */
type RowPages = Iterable<readonly MemoryEntry[]> | AsyncIterable<readonly MemoryEntry[]>;

/** Groups rows fed a page at a time; between pages only what the survivor order reads of a row is
 * held. Map order is first appearance, so partitions keep the order the pages gave them. */
async function partitionRows(pages: RowPages): Promise<Partitions> {
  const partitions: Partitions = new Map();
  for await (const page of pages) {
    for (const entry of page) {
      if (!isCurrentDistilled(entry)) continue;
      // EI2: also split by restricted scope, else a private copy can delete the readable one.
      const partition = derivationPartitionKey(entry.tenantId, entry.scope, entry.originProject);
      let groups = partitions.get(partition);
      if (!groups) partitions.set(partition, (groups = new Map()));
      // Two people's copies of one text are two notes: a pass may not remove another person's.
      const key = `${entry.owner ?? ''}\u0000${duplicateKey(identityText(entry))}`;
      const group = groups.get(key);
      if (group) group.push(dedupRow(entry));
      else groups.set(key, [dedupRow(entry)]);
    }
  }
  return partitions;
}

/** The candidates' partitions in the order a read of every current row first meets them. */
async function candidatePartitions(store: StoreWith<'consolidation'>): Promise<Partitions> {
  const { rows, firstSeen } = await store.consolidation.duplicateCandidates();
  const rank = new Map<string, number>();
  firstSeen.forEach((seen, i) => {
    const key = derivationPartitionKey(seen.tenantId, seen.scope, seen.originProject);
    if (!rank.has(key)) rank.set(key, i);
  });
  const at = (key: string): number => rank.get(key) ?? firstSeen.length;
  return new Map([...(await partitionRows([rows]))].sort(([a], [b]) => at(a) - at(b)));
}

async function scanPairs(
  store: StoreWith<'consolidation' | 'auditMaintenance'>,
  partitions: Partitions,
): Promise<DedupPair[]> {
  const losers = [...partitions.values()].flatMap((groups) =>
    [...groups.values()].flatMap((group) => settle(group).losers),
  );
  const backing = await store.auditMaintenance.objectBackedAmong(losers.map((loser) => loser.id));
  return [...partitions.values()].flatMap((groups) => partitionPairs(groups, backing));
}

/** Remove the weaker copy of same-text (apart from spacing) memories of one owner, or of none,
 * within one tenant. Strength wins, then retrievals; `threshold` is ignored; `pages` feeds
 * every row in place of the candidates read. */
export async function deduplicateStore(
  store: StoreWith<'consolidation' | 'auditMaintenance'>,
  options: { threshold?: number; dryRun?: boolean; actor?: string; pages?: RowPages } = {},
): Promise<DedupResult> {
  // Only current distilled rows compete: raw rows are append-only (the delete trigger would abort
  // sleep mid-loop) and superseded rows are history.
  const partitions = options.pages
    ? await partitionRows(options.pages)
    : await candidatePartitions(store);
  const pairs = await scanPairs(store, partitions);
  const done = options.dryRun ? pairs : await deletePairs(store, pairs, options.actor);
  return { removed: done.length, pairs: done };
}

/** The pairs whose loser was deleted; one store call, one transaction per batch of deletes. */
async function deletePairs(
  store: StoreWith<'consolidation' | 'auditMaintenance'>,
  pairs: readonly DedupPair[],
  actor: string | undefined,
): Promise<DedupPair[]> {
  const targets = pairs.map((p) => ({
    id: p.removed,
    reason: `dedup: duplicate of ${p.kept}`,
    twinId: p.kept,
  }));
  const gone = new Set(
    await store.auditMaintenance.deleteAutomatically(targets, actor ?? CLI_ACTOR),
  );
  // A loser named twice went once, so only its first pair reports the delete.
  return pairs.filter((p) => gone.delete(p.removed));
}
