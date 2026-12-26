import type { MemoryEntry } from '../../base/memory/entry.js';
import { estimateTokens } from '../../base/util/token-text.js';
import { shownText } from '../../base/memory/lead-in.js';
import { compareScoredResults } from '../../base/rank/compare.js';
import { answerKey } from '../../base/util/same-text.js';
import { churnStaleFactor } from './boosts.js';
import {
  DEFAULT_MIN_RESULTS,
  type ResultCost,
  type SearchResult,
} from '../../base/rank/search-types.js';

/** When an extracted fact and its source both match, keeps the higher-scoring one (usually the
 * fact); `scored` is best first. */
export function dedupeExtracted(scored: SearchResult[]): SearchResult[] {
  const kept = new Set<string>();
  const sourcesOfKept = new Set<string>();
  return scored.filter(({ entry }) => {
    const source = entry.extractedFrom;
    if (source ? kept.has(source) : sourcesOfKept.has(entry.id)) return false;
    if (source) sourcesOfKept.add(source);
    kept.add(entry.id);
    return true;
  });
}

const DAG_CHILD_SCORE_FACTOR = 0.9;

/** DAG drill-down: a matched summary pulls its children from `pool` in at 0.9x its score; sorts
 * `results` in place. */
export function withDagChildren(results: SearchResult[], pool: MemoryEntry[]): SearchResult[] {
  const summaryIds = new Set(
    results.filter((r) => r.entry.tags.includes('dag-summary')).map((r) => r.entry.id),
  );
  if (summaryIds.size === 0) return results;
  const children = pool.filter((e) => e.dagParentId && summaryIds.has(e.dagParentId));
  // The first result of an id wins, and a child added below counts for the rows after it.
  const resultById = new Map<string, SearchResult>();
  for (const r of results) if (!resultById.has(r.entry.id)) resultById.set(r.entry.id, r);
  for (const child of children) {
    if (resultById.has(child.id)) continue;
    const parentResult = child.dagParentId ? resultById.get(child.dagParentId) : undefined;
    const childScore = parentResult
      ? parentResult.score * DAG_CHILD_SCORE_FACTOR * churnStaleFactor(child)
      : 0;
    const added = {
      entry: child,
      score: childScore,
      bm25: 0,
      cosine: 0,
      tokens: estimateTokens(shownText(child)),
    };
    results.push(added);
    resultById.set(child.id, added);
  }
  results.sort(compareScoredResults);
  return results;
}

// Skip-and-continue, with the first minResults kept whatever they cost; one loop so every engine
// spends alike. A later unpinned copy of a kept text spends nothing.
export function fitBudget<T extends SearchResult>(
  ordered: T[],
  budget: number,
  minResults: number | undefined,
  cost?: ResultCost,
): T[] {
  const floor = minResults ?? DEFAULT_MIN_RESULTS;
  const results: T[] = [];
  const kept = new Set<string>();
  let used = 0;
  for (const r of ordered) {
    const tokens = cost ? cost(r) : r.tokens;
    if (results.length >= floor && used + tokens > budget) continue;
    const key = answerKey(r.entry);
    if (kept.has(key) && !r.entry.pinned) continue;
    kept.add(key);
    used += tokens;
    results.push(r);
  }
  return results;
}
