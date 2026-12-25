import type { MemoryEntry } from '../../base/memory/entry.js';
import type { EmbeddingsConfig, HippoConfig, RuntimeSettings } from '../../base/config/config.js';
import type { EmbedderFor, EmbeddingProvider } from '../../base/ports/embedder.js';
import { queryTokenize } from '../../base/util/tokenize.js';
import type { EvalSwitches } from '../../base/memory/eval-switches.js';
import { pathTagsOf } from './path-context.js';
import { compareScoredResults } from '../../base/rank/compare.js';
import { DEFAULT_EMBEDDING_WEIGHT } from '../../base/rank/recall-defaults.js';
import type { RerankerFn, RerankerOptions } from '../../base/ports/reranker.js';
import { bm25Score, buildCorpus, entryText, type BM25Corpus } from './bm25.js';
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
import { dedupeExtracted, fitBudget, withDagChildren } from './finalize.js';
import {
  DEFAULT_RECALL_BUDGET,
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
};

/**
 * BM25 blended with cosine similarity when `source` holds vectors and a provider is available, BM25
 * * strength * recency otherwise.
 */
export async function hybridSearch(
  query: string,
  entries: MemoryEntry[],
  options: HybridRankOptions & RankTime,
): Promise<SearchResult[]> {
  const { source, preparedCorpus } = options;
  const [ranking] = await rankStores(query, [{ entries, source, preparedCorpus }], options);
  return ranking.results;
}

/** A ranking and the stored vectors it used, by id; none when it ranked by BM25 alone. */
export interface StoreRanking {
  readonly results: SearchResult[];
  readonly embeddingIndex: VectorArm['embeddingIndex'];
}

/** One store's rows, with where its vectors are read. */
export interface StoreRows extends Pick<HybridInputs, 'source' | 'preparedCorpus'> {
  readonly entries: MemoryEntry[];
}

/** `hybridSearch` over each store, on one scale, so that a caller can order their rows together. */
export async function rankStores(
  query: string,
  stores: readonly StoreRows[],
  options: Omit<HybridRankOptions, 'source' | 'preparedCorpus'> & RankTime,
): Promise<StoreRanking[]> {
  const now = rankNow(options);
  const queryTerms = queryTokenize(query);
  const read: StoreScores[] = [];
  // One after the other: both stores share the query-embedding deadline and the local model.
  for (const rows of stores) read.push(await scoreStore(query, queryTerms, rows, options));
  const maxBm25 = Math.max(1e-9, ...read.map((r) => r.maxBm25));
  // A store without vectors scores as rows without one do: its raw word score has no upper end.
  const useEmbeddings = read.some((r) => r.arm.useEmbeddings);

  return Promise.all(
    read.map(async ({ arm, fusion, rrfScores }) => {
      const scored = scoreHybridPool({
        ...fusion,
        queryTerms,
        maxBm25,
        useEmbeddings,
        rrfScores,
        explain: options.explain ?? false,
        boosts: hybridBoostContext(query, arm.entries, now, options),
      });
      const results = await orderAndFit(query, scored, arm, options);
      return { results, embeddingIndex: arm.embeddingIndex };
    }),
  );
}

interface StoreScores {
  readonly arm: VectorArm;
  readonly fusion: ArmFusion;
  readonly rrfScores: Map<number, number> | null;
  readonly maxBm25: number;
}

async function scoreStore(
  query: string,
  queryTerms: string[],
  { entries, source, preparedCorpus }: StoreRows,
  options: HybridRankOptions & RankTime,
): Promise<StoreScores> {
  const pool = queryTerms.length === 0 ? [] : currentEntries(entries, options);
  const arm = await resolveVectorArm(query, pool, pool.length === 0 ? undefined : source, options);
  const fusion = armFusion(arm, queryTerms, { ...options, preparedCorpus });
  const rrfScores =
    arm.useEmbeddings && options.scoring === 'rrf'
      ? await fuseRanks({
          ...fusion,
          graph: graphStoresOf(source, options),
          graphStream: options.graphStream,
        })
      : null;
  return { arm, fusion, rrfScores, maxBm25: fusion.bm25Scores.reduce((a, b) => Math.max(a, b), 0) };
}

type ArmFusion = Omit<FusionInput, 'graph' | 'graphStream'>;

function armFusion(arm: VectorArm, queryTerms: string[], options: HybridRankOptions): ArmFusion {
  const embeddingWeight = options.embeddingWeight ?? DEFAULT_EMBEDDING_WEIGHT;
  // A prepared corpus covers the caller's entries only, so rows the vector arm added force a
  // rebuild.
  const corpus =
    (arm.addedRows ? undefined : options.preparedCorpus) ?? buildCorpus(arm.entries.map(entryText));
  const bm25Scores = arm.entries.map((_, i) => bm25Score(corpus, i, queryTerms));
  const dense = denseScores(arm);
  return {
    entries: arm.entries,
    bm25Scores,
    dense,
    bm25Weight: 1 - embeddingWeight,
    embeddingWeight,
  };
}

/** Score order, then MMR or the reranker over the deduped rows and their DAG children, then the
 * budget. */
async function orderAndFit(
  query: string,
  scored: SearchResult[],
  arm: VectorArm,
  options: HybridRankOptions,
): Promise<SearchResult[]> {
  scored.sort(compareScoredResults);
  const ordered = await orderHybrid(
    query,
    withDagChildren(dedupeExtracted(scored), arm.entries),
    arm,
    options,
  );
  return fitBudget(
    ordered,
    options.budget ?? DEFAULT_RECALL_BUDGET,
    options.minResults,
    options.cost,
  );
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
