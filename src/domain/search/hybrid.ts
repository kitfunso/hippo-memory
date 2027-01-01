import type { MemoryEntry } from '../../base/memory/entry.js';
import type { EmbeddingsConfig, HippoConfig, RuntimeSettings } from '../../base/config/config.js';
import type { EmbedderFor, EmbeddingProvider } from '../../base/ports/embedder.js';
import { queryTokenize } from '../../base/util/tokenize.js';
import type { EvalSwitches } from '../../base/memory/eval-switches.js';
import { pathTagsOf } from './path-context.js';
import { compareScoredResults } from '../../base/rank/compare.js';
import { DEFAULT_EMBEDDING_WEIGHT } from '../../base/rank/recall-defaults.js';
import type { RerankerFn, RerankerOptions } from '../../base/ports/reranker.js';
import { bm25Score, buildCorpus, entryText, rareWordCover, type BM25Corpus } from './bm25.js';
import { currentEntries } from './as-of.js';
import { rankAblationOf, rankStrength, summaryScoring, type BoostContext } from './boosts.js';
import { temporalContext } from './temporal.js';
import {
  denseScores,
  resolveVectorArm,
  type HybridVectorCandidates,
  type VectorArm,
  type VectorSource,
} from './vector.js';
import { fuseRanks, type FusionInput, type GraphStreamOptions } from './fusion.js';
import { scoreHybridPool } from './hybrid-score.js';
import { applyReranker, mmrOrder } from './rerank.js';
import {
  dedupeExtracted,
  fitBothOrders,
  withDagChildren,
  type BothOrders,
  type FitBothOptions,
} from './finalize.js';
import {
  rankNow,
  type RankTime,
  type ResultCost,
  type SearchResult,
} from '../../base/rank/search-types.js';
import type { StoreWith } from '../../base/ports/store.js';

/** How BM25 and cosine combine, and whether the score breakdown is kept. */
export interface HybridBlend {
  embeddingWeight?: number;
  /** 'blend' (weighted sum of BM25 and cosine, default) or 'rrf' (reciprocal rank fusion of
   * their ranks). */
  scoring?: 'blend' | 'rrf';
  /**
   * Graph-proximity third RRF list; active only with `scoring: 'rrf'`, embeddings and a `hippoRoot`
   * or `source`. See src/domain/graph/stream.ts.
   */
  graphStream?: GraphStreamOptions;
  explain?: boolean;
}

/** The reordering after scoring: MMR, then the optional reranker. */
export interface HybridOrder {
  /** Disable MMR re-ranking even when embeddings are available. */
  mmr?: boolean;
  /** MMR balance: 1.0 = pure relevance, 0.0 = pure diversity. Default 0.7. */
  mmrLambda?: number;
  /** Optional reranker. Runs after MMR, before budget filtering. See src/base/ports/reranker.ts. */
  reranker?: RerankerFn;
  /** Options passed through to the reranker. */
  rerankerOptions?: RerankerOptions;
}

/** The scope and summary boosts. */
export interface HybridBoosts {
  /** Active scope for scope-boost scoring; `runtime.activeScope` when not provided. */
  scope?: string | null;
  /**
   * Multiplier on DAG summary scores. Default 0.85 (`runtime.summaryDeboost` overrides; per-call
   * wins). 1.0 disables.
   */
  summaryDeboost?: number;
  /** 1.05 micro-boost for summaries rebuilt within 7 days. Default true. */
  summaryFreshness?: boolean;
}

/** Which rows may rank. */
export interface HybridFilters {
  /** Include superseded memories in results. Default false. */
  includeSuperseded?: boolean;
  /** Filter to memories current at this ISO date string. */
  asOf?: string;
}

/** How many results come back and what each costs. */
export interface HybridBudget {
  budget?: number;
  /** Minimum number of results to return regardless of budget. Default 1. */
  minResults?: number;
  /** Budget cost per result; the caller that prints passes the cost of its printed text. */
  cost?: ResultCost;
}

/** What the caller already prepared: the corpus, the vector arm and its deadline. */
export interface HybridInputs {
  /**
   * Corpus from `buildCorpus` over the same `entries` in the same order (content + tags), reused to
   * skip tokenizing.
   */
  preparedCorpus?: BM25Corpus;
  /**
   * Add the rows nearest the query vector, not only rescore `entries`; without it a row no query
   * word matches cannot surface.
   */
  vectorCandidates?: HybridVectorCandidates;
  /** Where vectors and the graph are read, in place of `hippoRoot`, `store` and `embeddings`. */
  source?: VectorSource;
  /** The deadline a caller already started for this recall's query embedding; a fresh budget
   * when unset. */
  queryEmbedDeadline?: AbortSignal;
  /** The request's abort signal; a fresh query-embedding budget ends with it too. */
  signal?: AbortSignal;
}

/** The clock and the root's environment settings. */
export interface HybridSettings {
  now?: Date;
  /** The root's environment settings: the scope, summary deboost and query-embedding budget a
   * call names none of. */
  runtime?: RuntimeSettings;
  /** The strength model and rank switches the caller runs under; absent, production ranking. */
  switches?: EvalSwitches;
  /** The folder the caller runs in: memories tagged with its path segments rank higher. Absent,
   * no path boost. */
  cwd?: string;
}

/** The published wrapper's folder fields: hippo.db under `hippoRoot` when the caller names no
 * store. */
export interface HybridFolder {
  hippoRoot?: string;
  /** The caller's embeddings config for `hippoRoot`; absent, its config.json is read. */
  embeddings?: EmbeddingsConfig;
  /** Where vectors are read; hippo.db under `hippoRoot` when unset. */
  store?: StoreWith<never, 'vectors' | 'graphReads'>;
}

/** Every ranking field, flat because the published hybridSearch and the frozen eval scripts pass
 * them that way. */
type HybridRanking = HybridBlend &
  HybridOrder &
  HybridBoosts &
  HybridFilters &
  HybridBudget &
  HybridInputs &
  HybridSettings;

/** The published hybridSearch's options: the ranking fields and the folder it reads when it
 * names no store. */
export type HybridSearchOptions = HybridRanking & HybridFolder;

/** hybridSearch's options once the caller names its stores; the folder fields belong to the
 * published wrapper. */
export type HybridRankOptions = HybridRanking & {
  /** The global store the graph stream also walks; the published wrapper opens it from
   * `graphStream.globalRoot`. */
  graphGlobal?: StoreWith<never, 'graphReads'>;
  /** Every word score keeps its whole weight, however rare the words it shares with the query, and variety may lift
   * any note: the order before rare words counted. */
  wholeWordWeight?: boolean;
  onOldOrder?: FitBothOptions['onOldOrder'];
};

/**
 * BM25 blended with cosine similarity when `source` holds vectors and a provider is available, BM25
 * * strength * recency otherwise. In the blend, the BM25 of a memory with a vector counts by how
 * rare the words are that it shares with the query. The list is never longer than it would be with
 * whole word weights.
 */
export async function hybridSearch(
  query: string,
  entries: MemoryEntry[],
  options: HybridRankOptions & RankTime,
): Promise<SearchResult[]> {
  const [ranking] = await rankStores(query, [{ entries, source: options.source }], options);
  return fitBothOrders(ranking, options);
}

/** A ranking before any cut and the stored vectors it used, by id; none when it ranked by BM25
 * alone. */
export interface StoreRanking extends BothOrders {
  readonly embeddingIndex: VectorArm['embeddingIndex'];
}

/** One store's rows, with where its vectors are read; its own `vectorCandidates` win over the call's. */
export interface StoreRows extends Pick<HybridInputs, 'source'> {
  readonly vectorCandidates?: HybridVectorCandidates;
  readonly entries: MemoryEntry[];
}

/** `hybridSearch` over each store, on one scale, so that a caller can order their rows together. */
export async function rankStores(
  query: string,
  stores: readonly StoreRows[],
  options: Omit<HybridRankOptions, 'source'> & RankTime,
): Promise<StoreRanking[]> {
  const now = rankNow(options);
  const queryTerms = queryTokenize(query);
  const arms: VectorArm[] = [];
  // One after the other: both stores share the query-embedding deadline and the local model.
  for (const { entries, source, vectorCandidates = options.vectorCandidates } of stores) {
    const pool = queryTerms.length === 0 ? [] : currentEntries(entries, options);
    const reach = pool.length === 0 ? undefined : source;
    arms.push(await resolveVectorArm(query, pool, reach, { ...options, vectorCandidates }));
  }
  const fusions = armFusions(arms, queryTerms, options);
  const maxBm25 = fusions.flatMap((f) => f.bm25Scores).reduce((a, b) => Math.max(a, b), 1e-9);
  // One scale for both stores: a raw word score has no upper end.
  const useEmbeddings = arms.some((arm) => arm.useEmbeddings);
  const { scoring, wholeWordWeight, reranker } = options;
  const twoOrders = useEmbeddings && scoring !== 'rrf' && !wholeWordWeight && !reranker;

  return Promise.all(
    arms.map(async (arm, i) => {
      const fusion = fusions[i];
      const input = {
        ...fusion,
        queryTerms,
        maxBm25,
        useEmbeddings,
        rrfScores: await rrfScoresOf(arm, fusion, stores[i].source, options),
        explain: options.explain ?? false,
        boosts: hybridBoostContext(query, arm.entries, now, options),
      };
      const results = await orderScored(query, scoreHybridPool(input), arm, options);
      if (!twoOrders) return { results, embeddingIndex: arm.embeddingIndex };
      const wordWeights = wholeWeights(fusion);
      const oldScored = scoreHybridPool({ ...input, wordWeights });
      const old = await orderScored(query, oldScored, arm, { ...options, wholeWordWeight: true });
      return { results, old, embeddingIndex: arm.embeddingIndex };
    }),
  );
}

// A note with half of the question's rarity is a clear word match, so it keeps the whole weight.
const FULL_WEIGHT_COVER = 0.5;

type ArmFusion = Omit<FusionInput, 'graph' | 'graphStream'> & { readonly wordWeights: number[] };

/** Each store's word and meaning scores, from one word count: how rare a word is in one store says
 * nothing about the other. */
function armFusions(
  arms: readonly VectorArm[],
  queryTerms: string[],
  options: HybridRankOptions,
): ArmFusion[] {
  const embeddingWeight = options.embeddingWeight ?? DEFAULT_EMBEDDING_WEIGHT;
  // A prepared corpus covers the caller's entries only, so rows the vector arm added force a
  // rebuild.
  const prepared = arms.some((arm) => arm.addedRows) ? undefined : options.preparedCorpus;
  const corpus = prepared ?? buildCorpus(arms.flatMap((arm) => arm.entries.map(entryText)));
  const dense = arms.map(denseScores);
  const bestCosine = dense.flatMap((d) => d.cosine).reduce((a, b) => Math.max(a, b), 0);
  const bm25Weight = 1 - embeddingWeight;
  const cover = rareWordCover(corpus, queryTerms);
  const byRarity = options.wholeWordWeight ? [] : dense.flatMap((d) => d.hadVec);
  let next = 0;
  return arms.map((arm, i) => {
    const docs = arm.entries.map(() => next++);
    // Without vectors, the share of the question's words a note holds stands in for its meaning.
    const standIn = arm.useEmbeddings ? 0 : embeddingWeight * bestCosine;
    const held = (doc: number) => queryTerms.filter((t) => corpus.docs[doc].includes(t)).length;
    return {
      entries: arm.entries,
      bm25Scores: docs.map((doc) => bm25Score(corpus, doc, queryTerms)),
      dense: dense[i],
      bm25Weight,
      wordWeights: docs.map((doc) =>
        byRarity[doc]
          ? bm25Weight * Math.min(1, cover(doc) / FULL_WEIGHT_COVER)
          : bm25Weight + (standIn * held(doc)) / queryTerms.length,
      ),
      embeddingWeight,
    };
  });
}

/** The word weights of a store without the rarity of the words. */
function wholeWeights({ wordWeights, dense, bm25Weight }: ArmFusion): number[] {
  return wordWeights.map((weight, doc) => (dense.hadVec[doc] ? bm25Weight : weight));
}

/** The rank-fusion scores when the caller asks for them and the store has vectors. */
async function rrfScoresOf(
  arm: VectorArm,
  fusion: ArmFusion,
  source: VectorSource | undefined,
  options: HybridRankOptions,
): Promise<Map<number, number> | null> {
  if (!arm.useEmbeddings || options.scoring !== 'rrf') return null;
  const graph = graphStoresOf(source, options);
  return fuseRanks({ ...fusion, graph, graphStream: options.graphStream });
}

/** Score order, then MMR or the reranker over the deduped rows and their DAG children. */
function orderScored(
  query: string,
  scored: SearchResult[],
  arm: VectorArm,
  options: HybridRankOptions,
): Promise<SearchResult[]> {
  scored.sort(compareScoredResults);
  const rows = withDagChildren(dedupeExtracted(scored), arm.entries);
  return orderHybrid(query, rows, arm, options);
}

/** The vector arm over `store`, embedding queries with the provider `embedderFor` builds from
 * `config`; a store that keeps no vectors has none, so its search ranks by BM25. */
export function vectorSourceOf({
  store,
  config,
  onHippoDb,
  embedderFor,
}: {
  store: StoreWith<never, 'vectors' | 'graphReads'>;
  config: Pick<HippoConfig, 'embeddings'>;
  onHippoDb?: boolean;
  embedderFor: EmbedderFor;
}): VectorSource | undefined {
  const { vectors, graphReads } = store;
  if (vectors === undefined) return undefined;
  const provider = (): EmbeddingProvider => embedderFor(config.embeddings);
  return { store, vectors, graphReads, provider, onHippoDb };
}

/** The graphs the graph list walks: the source store's and the global one's, each when kept. */
function graphStoresOf(
  source: VectorSource | undefined,
  options: HybridRankOptions,
): FusionInput['graph'] {
  const graphReads = source?.graphReads;
  if (graphReads === undefined) return undefined;
  const global = options.graphGlobal?.graphReads;
  return { store: { graphReads }, global: global && { graphReads: global } };
}

function hybridBoostContext(
  query: string,
  pool: MemoryEntry[],
  now: Date,
  options: HybridRankOptions,
): BoostContext {
  return {
    now,
    pathTags: pathTagsOf(options.cwd),
    scope: options.scope !== undefined ? options.scope : (options.runtime?.activeScope ?? null),
    temporal: temporalContext(query, pool),
    outcome: true,
    summary: summaryScoring(options),
    strength: rankStrength(options),
    ablation: rankAblationOf(options),
  };
}

/** MMR when vectors are loaded, then the optional reranker. */
async function orderHybrid(
  query: string,
  scored: SearchResult[],
  arm: VectorArm,
  options: HybridRankOptions,
): Promise<SearchResult[]> {
  const ordered = mmrOrder(scored, arm.embeddingIndex, options);
  return options.reranker
    ? applyReranker({
        query,
        ordered,
        reranker: options.reranker,
        rerankerOptions: options.rerankerOptions,
      })
    : ordered;
}
