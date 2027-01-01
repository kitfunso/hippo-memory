import { cosineOf } from '../../base/rank/cosine.js';
import type { RerankerFn, RerankerOptions, RerankResult } from '../../base/ports/reranker.js';
import { DEFAULT_MMR_LAMBDA, type SearchResult } from '../../base/rank/search-types.js';
import { DEFAULT_RERANK_TOP_K } from '../../base/util/limits.js';

export { DEFAULT_RERANK_TOP_K };

// MMR is O(K^2) cosine ops; candidates below this window never survive budget filtering anyway.
const MMR_CANDIDATE_CAP = 100;

/** MMR: repeatedly picks the candidate maximising lambda * relevance - (1 - lambda) * max(cos(cand,
 * picked)). A candidate with a vector and less than (2 * lambda - 1) / lambda of the best relevance
 * left cannot be picked yet. Input must be sorted by relevance; strict `>` keeps ties first-wins, so
 * a deterministic input stays deterministic.
 */
export function mmrRerank(
  scored: SearchResult[],
  embeddingIndex: Record<string, ArrayLike<number>>,
  lambda: number,
  { explain = false, wholeWordWeight = false }: Pick<MmrOptions, 'explain' | 'wholeWordWeight'>,
): SearchResult[] {
  if (scored.length === 0) return scored;

  const maxScore = scored[0].score || 1;
  const normScore = scored.map((r) => r.score / maxScore);
  const vectors = scored.map((r) => embeddingIndex[r.entry.id] ?? null);
  // Each row's closeness to its nearest picked row, kept as rows are picked.
  const maxSims = scored.map(() => 0);

  // The share of the top score that variety can lift a note over, held at each place in the list.
  const leastShare = wholeWordWeight ? 0 : Math.max(0, 1 - (1 - lambda) / lambda);

  const picked: SearchResult[] = [];
  const remaining = new Set<number>(scored.map((_, i) => i));

  while (remaining.size > 0) {
    let bestIdx = -1;
    let bestMmr = -Infinity;
    let floor: number | undefined;
    for (const i of remaining) {
      // The set keeps the sorted order, so the first one left has the best score.
      floor ??= leastShare * normScore[i];
      // A score from words alone reads low beside a score with meaning, so it is not held back.
      if (normScore[i] < floor && vectors[i]) continue;
      const mmr = lambda * normScore[i] - (1 - lambda) * maxSims[i];
      if (mmr > bestMmr) {
        bestMmr = mmr;
        bestIdx = i;
      }
    }
    if (bestIdx === -1) break;
    remaining.delete(bestIdx);
    picked.push(scored[bestIdx]);
    for (const i of remaining) {
      const sim = similarity(vectors[i], vectors[bestIdx]);
      if (sim > maxSims[i]) maxSims[i] = sim;
    }
  }

  if (explain) attachMmrRanks(scored, picked);
  return picked;
}

function similarity(a: ArrayLike<number> | null, b: ArrayLike<number> | null): number {
  return a && b ? cosineOf(a, b) : 0;
}

function attachMmrRanks(scored: SearchResult[], picked: SearchResult[]): void {
  const preRank = new Map<string, number>();
  scored.forEach((r, i) => preRank.set(r.entry.id, i + 1));
  picked.forEach((r, i) => {
    if (r.breakdown) {
      r.breakdown.preMmrRank = preRank.get(r.entry.id);
      r.breakdown.postMmrRank = i + 1;
    }
  });
}

/** MMR over the top window only; the tail keeps its relevance order. */
export function applyMmrWindow(
  scored: SearchResult[],
  embeddingIndex: Record<string, ArrayLike<number>>,
  lambda: number,
  options: MmrOptions,
): SearchResult[] {
  const head = scored.slice(0, MMR_CANDIDATE_CAP);
  const tail = scored.slice(MMR_CANDIDATE_CAP);
  return [...mmrRerank(head, embeddingIndex, lambda, options), ...tail];
}

export interface MmrOptions {
  readonly mmr?: boolean;
  readonly mmrLambda?: number;
  readonly explain?: boolean;
  /** Variety may lift any note, as it may where every word keeps its whole weight. */
  readonly wholeWordWeight?: boolean;
}

/** `scored` in its final order: MMR unless it is off, has nothing to trade or no vectors are
 * loaded. */
export function mmrOrder(
  scored: SearchResult[],
  embeddingIndex: Record<string, ArrayLike<number>>,
  options: MmrOptions,
): SearchResult[] {
  const { mmr = true, mmrLambda = DEFAULT_MMR_LAMBDA } = options;
  if (!mmr || mmrLambda >= 1 || scored.length <= 1) return scored;
  if (Object.keys(embeddingIndex).length === 0) return scored;
  return applyMmrWindow(scored, embeddingIndex, mmrLambda, options);
}

export interface ApplyRerankerOptions {
  readonly query: string;
  readonly ordered: SearchResult[];
  readonly reranker: RerankerFn;
  readonly rerankerOptions?: RerankerOptions;
  readonly onRanked?: (ranked: RerankResult) => SearchResult;
}

/** Reranks the top `topK` (default 50), stamps pre and post ranks, then maps each head row
 * through `onRanked`. */
export async function applyReranker({
  query,
  ordered,
  reranker,
  rerankerOptions,
  onRanked,
}: ApplyRerankerOptions): Promise<SearchResult[]> {
  const topK = rerankerOptions?.topK ?? DEFAULT_RERANK_TOP_K;
  const head = ordered.slice(0, topK).map((r, i) => ({ ...r, preRerankRank: i + 1 }));
  const tail = ordered.slice(topK);
  const reranked = await reranker(query, head, { ...rerankerOptions, topK });
  const ranked = reranked.map((r, i) => ({ ...r, postRerankRank: i + 1 }));
  return [...(onRanked ? ranked.map(onRanked) : ranked), ...tail];
}
