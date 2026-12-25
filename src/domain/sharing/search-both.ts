// Search across the local and global stores, merged into one ranked, budgeted list.

import { compareScoresDesc } from '../../base/rank/compare.js';
import { MemoryEntry } from '../../base/memory/entry.js';
import type { RuntimeSettings } from '../../base/config/config.js';
import type { EmbedderFor } from '../../base/ports/embedder.js';
import {
  passesScopeFilterForRecall,
  passesCliRecallScopeFilter,
  recallScopeFilter,
} from '../../base/scope/recall-scope.js';
import { currentEntries } from '../search/as-of.js';
import { buildCorpus, entryText } from '../search/bm25.js';
import { hybridSearch, vectorSourceOf } from '../search/hybrid.js';
import type { ConfiguredFolder } from '../../base/config/configured-folder.js';
import { fitBudget } from '../search/finalize.js';
import {
  DEFAULT_LOCAL_BUMP,
  DEFAULT_RECALL_BUDGET,
  type RankTime,
  type SearchResult,
  type ResultCost,
} from '../../base/rank/search-types.js';
import {
  startQueryEmbedDeadline,
  type HybridVectorCandidates,
  type VectorSource,
} from '../search/vector.js';
import type { EvalSwitches } from '../../base/memory/eval-switches.js';
import { answerKey } from '../../base/util/same-text.js';
import type { TenantId } from '../../base/util/tenant.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import type { SharingStore } from './text-keys.js';

const FILTERED_SEARCH_WINDOW = 5000;

// The rows are already copied; a failed background embed only delays vectors, so it warns instead
// of throwing.
export function logEmbedAllFailure<E>(caller: string, err: E): void {
  log.warn(
    `${caller}: background embed failed (${errorMessage(err)}); run 'hippo embed' to backfill`,
    errorFields(err),
  );
}

export interface SearchOptions {
  budget?: number;
  now?: Date;
  minResults?: number;
}

export interface HybridSearchOptions extends SearchOptions {
  embeddingWeight?: number;
  explain?: boolean;
  mmr?: boolean;
  mmrLambda?: number;
  /** Multiplier applied to local-store scores when merging with global.
   *  Defaults to 1.2. Use 1.0 to remove the local bias for eval comparisons. */
  localBump?: number;
  /** Active scope for scope-boost scoring; `runtime.activeScope` when not provided. */
  scope?: string | null;
  /** The root's environment settings: scope, summary deboost and query-embedding budget, when
   * the call sets none. */
  runtime?: RuntimeSettings;
  /** The folder the caller runs in, whose path segments boost a memory in both stores; absent,
   * no path boost. */
  cwd?: string;
  /** The strength model and rank switches both stores rank under; absent, production ranking. */
  switches?: EvalSwitches;
  /** Include superseded memories in results. Default false. */
  includeSuperseded?: boolean;
  /** Filter to memories current at this ISO date string. */
  asOf?: string;
  /** Budget cost per result, spent the same way in each store and in the merged list. */
  cost?: ResultCost;
  /** Propagated to underlying hybridSearch calls.
   *  Per-call > the root's HIPPO_SUMMARY_DEBOOST > 0.85 default. */
  summaryDeboost?: number;
  /** Propagated. Default true (1.05 boost if rebuilt within 7d). */
  summaryFreshness?: boolean;
  /** Optional admission predicate applied to the loaded candidates of BOTH stores before
   * ranking, cross-store dedupe and budgeting, so an excluded row cannot shadow its admitted
   * duplicate or saturate the budget. Undefined (recall paths never set it) means no filter. */
  entryFilter?: (entry: MemoryEntry) => boolean;
  /** Recall scope filter for `searchBothHybrid`: absent is the only unfiltered mode; present
   * uses `loadRecallSearchEntries` plus a JS post-filter. `{}` = default-deny (legacy and
   * `<source>:private:*` excluded); `{ requested: 'X' }` = exact; `{ requested: 'X', additive:
   * true }` = default plus X. An object, not `string | null`, because the sibling `scope` option
   * already gives null a different meaning. Do not pass `{}` casually from non-recall paths. */
  recallScope?: { requested?: string; additive?: boolean; ownScope?: string };
}

/** `HybridSearchOptions` with the tenant both stores are read as (the eval harness reads every
 * tenant's) and the embedder each store's vector arm uses. */
export type BothStoresSearch = HybridSearchOptions &
  RankTime & { readonly tenantId: TenantId; readonly embedderFor: EmbedderFor };

/** Hybrid search across both local and global stores, using embeddings when available.
 *  Each store ranks through hybridSearch, then the local bump, one copy per text and the shared budget apply. */
export async function searchBothHybrid(
  query: string,
  local: ConfiguredFolder<SharingStore>,
  global: ConfiguredFolder<SharingStore>,
  options: BothStoresSearch,
): Promise<SearchResult[]> {
  const { embedderFor } = options;
  const admit = scopeAdmission(options);
  const loaded = await Promise.all([
    loadStoreEntries(query, local.store, options),
    loadStoreEntries(query, global.store, options),
  ]);
  const [localEntries, globalEntries] = loaded.map((entries) => entries.filter(admit));
  const sources = {
    local: folderVectorSource(local, embedderFor),
    global: folderVectorSource(global, embedderFor),
  };
  return rankBothStores({
    query,
    sources,
    entries: { local: localEntries, global: globalEntries },
    vectorCandidates: recallVectorCandidates(options, admit),
    options,
  });
}

// Recall mode: push the scope predicate into SQL like api.recall, so quarantine/private rows
// never enter the candidates, shadow duplicates or use budget. The JS post-filter in
// scopeAdmission is the regex-only `<source>:private:*` half plus defense in depth on exact match.
async function loadStoreEntries(
  query: string,
  store: SharingStore,
  options: BothStoresSearch,
): Promise<MemoryEntry[]> {
  const { includeSuperseded, asOf, tenantId, entryFilter, recallScope } = options;
  // With an admission filter, lift the per-store candidate cap (DEFAULT_SEARCH_CANDIDATE_LIMIT) to
  // a bounded window: excluded rows could otherwise fill it first.
  const searchWindow = entryFilter ? FILTERED_SEARCH_WINDOW : undefined;
  const { sharing } = store;
  if (!(await store.folderFiles.home()).exists) return [];
  return recallScope
    ? sharing.recallEntries(query, {
        limit: searchWindow,
        tenantId,
        requestedScope: recallScope.requested,
        explicitScopeMode: recallScope.additive ? 'additive' : 'exact',
        includeSuperseded: Boolean(includeSuperseded) || Boolean(asOf),
        ownScope: recallScope.ownScope,
      })
    : sharing.searchEntries(query, searchWindow, tenantId);
}

function scopeAdmission(options: BothStoresSearch): (e: MemoryEntry) => boolean {
  const { entryFilter, recallScope } = options;
  const passesScope = (e: MemoryEntry): boolean =>
    !recallScope ||
    (recallScope.additive
      ? passesCliRecallScopeFilter(e.scope ?? null, recallScope.requested) ||
        passesScopeFilterForRecall(e.scope ?? null, undefined, recallScope.ownScope)
      : passesScopeFilterForRecall(e.scope ?? null, recallScope.requested, recallScope.ownScope));
  return (e: MemoryEntry): boolean => passesScope(e) && (!entryFilter || entryFilter(e));
}

// The vector arm loads under the same SQL rules as loadStoreEntries, then the same JS admission.
function recallVectorCandidates(
  options: BothStoresSearch,
  admit: (e: MemoryEntry) => boolean,
): HybridVectorCandidates {
  const { includeSuperseded, asOf, tenantId, recallScope } = options;
  return {
    tenantId,
    scope: recallScope
      ? recallScopeFilter(
          recallScope.requested,
          recallScope.additive ? 'additive' : 'exact',
          recallScope.ownScope,
        )
      : undefined,
    includeSuperseded: !recallScope || Boolean(includeSuperseded) || Boolean(asOf),
    admit,
  };
}

/** The store's own vectors, with the embedding provider its folder's config names. */
function folderVectorSource(
  { store, config }: ConfiguredFolder<SharingStore>,
  embedderFor: EmbedderFor,
): VectorSource | undefined {
  return vectorSourceOf({ store, config, onHippoDb: true, embedderFor });
}

/** Each store prices its rows already tagged, so a price that reads the store origin sees it
 * before the merge. */
function pricedAs(cost: ResultCost | undefined, isGlobal: boolean): ResultCost | undefined {
  return cost && ((r) => cost({ ...r, isGlobal }));
}

function mergeStoreResults(
  localResults: SearchResult[],
  globalResults: SearchResult[],
  localBump: number,
): Array<SearchResult & { isGlobal: boolean }> {
  // Tag global results. Local memories get a configurable priority bump.
  const tagged: Array<SearchResult & { isGlobal: boolean }> = [
    ...localResults.map((r) => ({
      ...r,
      isGlobal: false,
      score: r.score * localBump,
      breakdown: r.breakdown
        ? { ...r.breakdown, sourceBump: localBump, final: r.breakdown.final * localBump }
        : undefined,
    })),
    ...globalResults.map((r) => ({ ...r, isGlobal: true })),
  ];

  // Remove duplicates by content (local/global IDs differ after promote/share)
  const seen = new Set<string>();
  const deduped = tagged.filter((r) => {
    const key = answerKey(r.entry);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // PLAIN stable score sort on purpose: both inputs are deterministically ordered, and an exact tie
  // keeps the LOCAL result ahead of the global one (concat order).
  deduped.sort((a, b) => compareScoresDesc(a.score, b.score));
  return deduped;
}

export interface RankBothStoresOptions {
  readonly query: string;
  readonly sources: { local: VectorSource | undefined; global: VectorSource | undefined };
  readonly entries: { local: MemoryEntry[]; global: MemoryEntry[] };
  readonly vectorCandidates: HybridVectorCandidates;
  readonly options: HybridSearchOptions & RankTime;
}

/** Hybrid ranking of rows already loaded from each store: the local bump, one copy per text,
 * then the shared budget. */
export async function rankBothStores({
  query,
  sources,
  entries,
  vectorCandidates,
  options,
}: RankBothStoresOptions): Promise<SearchResult[]> {
  const {
    budget = DEFAULT_RECALL_BUDGET,
    localBump = DEFAULT_LOCAL_BUMP,
    minResults,
    cost,
  } = options;
  if (entries.local.length === 0 && entries.global.length === 0) return [];
  const local = currentEntries(entries.local, options);
  const global = currentEntries(entries.global, options);
  // One word count for both stores: how rare a word is in one store says nothing about the other.
  const corpus = buildCorpus([...local, ...global].map(entryText));
  const shared = sharedRanking(options, vectorCandidates);
  const side = (isGlobal: boolean) => ({
    ...shared,
    cost: pricedAs(cost, isGlobal),
    preparedCorpus: {
      ...corpus,
      docs: isGlobal ? corpus.docs.slice(local.length) : corpus.docs.slice(0, local.length),
    },
  });
  const localResults = await hybridSearch(query, local, { ...side(false), source: sources.local });
  const globalResults = await hybridSearch(query, global, {
    ...side(true),
    source: sources.global,
  });
  return fitBudget(
    mergeStoreResults(localResults, globalResults, localBump),
    budget,
    minResults,
    cost,
  );
}

// One deadline for both stores, so a provider that stalls on the first is not waited on again for
// the second.
function sharedRanking(
  options: HybridSearchOptions & RankTime,
  vectorCandidates: HybridVectorCandidates,
) {
  const {
    budget = DEFAULT_RECALL_BUDGET,
    switches,
    embeddingWeight,
    explain,
    mmr,
    mmrLambda,
    minResults,
    scope,
    includeSuperseded,
    asOf,
    summaryDeboost,
    summaryFreshness,
  } = options;
  return {
    budget,
    now: options.now,
    switches,
    embeddingWeight,
    explain,
    mmr,
    mmrLambda,
    minResults,
    scope,
    includeSuperseded,
    asOf,
    summaryDeboost,
    summaryFreshness,
    runtime: options.runtime,
    cwd: options.cwd,
    vectorCandidates,
    queryEmbedDeadline: startQueryEmbedDeadline(options),
  };
}
