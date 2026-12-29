// What the engines rank: the pool a recall loads and the search over it.
import { oneCopyPerMemory } from '../context/context-select.js';
import { DEFAULT_GRAPH_STREAM_WEIGHT } from '../../domain/graph/stream.js';
import { Layer, type MemoryEntry } from '../../base/memory/entry.js';
import { rankMultihop } from '../../domain/search/multihop.js';
import {
  passesCliRecallScopeFilter,
  passesScopeFilterForRecall,
  comesByPublicRule,
  recallScopeFilter,
} from '../../base/scope/recall-scope.js';
import { recallProjectAdmits } from '../../base/scope/read-admission.js';
import {
  inGlobalStore,
  nameFilterProject,
  projectNames,
} from '../../base/scope/project-identity.js';
import { answerKey, answerKeys, dropLaterCopies } from '../../base/util/same-text.js';
import { currentEntries } from '../../domain/search/as-of.js';
import { rankStrength } from '../../domain/search/boosts.js';
import {
  hybridSearch,
  vectorSourceOf,
  type HybridRankOptions,
} from '../../domain/search/hybrid.js';
import { holdsWordOf } from '../../domain/search/bm25.js';
import { searchByEngine } from '../../domain/search/engine.js';
import {
  DEFAULT_SEARCH_CANDIDATE_LIMIT,
  type RankTime,
  type SearchResult,
} from '../../base/rank/search-types.js';
import { rankBothStores } from '../../domain/sharing/search-both.js';
import { estimateTokens } from '../../base/util/token-text.js';
import { shownText } from '../../base/memory/lead-in.js';
import type { HybridVectorCandidates } from '../../domain/search/vector.js';
import type { RecallSearchArgs } from '../../base/ports/store/recall-writes.js';
import type { RecallProfile } from './profiles.js';
import type {
  RankRecallCtx,
  RecallGraphStream,
  RankRecallOptions,
  SettledOptions,
} from './pipeline.js';

interface RecallPool {
  local: MemoryEntry[];
  global: MemoryEntry[];
  total: number;
  dropped: number;
  /** Matches of other projects that the read left out, when it counts them. */
  others: number;
}

interface PoolScope {
  /** An explicit --scope unlocks that envelope scope. The regex-only `<source>:private:*` deny
   * is the JS half of the rule. */
  requested: string | undefined;
  /** An as-of read needs the rows a later write superseded. */
  loadSuperseded: boolean;
}

export function poolScope(opts: RankRecallOptions): PoolScope {
  return {
    requested: opts.explicitScope || undefined,
    loadSuperseded: opts.includeSuperseded || Boolean(opts.asOf),
  };
}

/** Whether a row passes the `--layer` and `--outcome` of the read; only a trace has an outcome. */
export function passesNamedFilters(
  e: MemoryEntry,
  { layer, outcome }: Pick<RankRecallOptions, 'layer' | 'outcome'>,
): boolean {
  if (layer && e.layer !== layer) return false;
  return !outcome || e.layer !== Layer.Trace || e.traceOutcome === outcome;
}

function scopeAdmits(opts: RankRecallOptions): (e: MemoryEntry) => boolean {
  const { requested } = poolScope(opts);
  const inScope = (e: MemoryEntry): boolean =>
    opts.scopeMode === 'exact'
      ? passesScopeFilterForRecall(e.scope ?? null, requested, opts.ownScope, opts.grants)
      : passesCliRecallScopeFilter(e.scope ?? null, requested);
  // A graph walk may start at a row of another layer. Else the row is dropped here, before the
  // ranking spends budget on it.
  if (opts.graphHops) return inScope;
  return (e) => inScope(e) && passesNamedFilters(e, opts);
}

function poolAdmits(opts: RankRecallOptions): (e: MemoryEntry) => boolean {
  const inScope = scopeAdmits(opts);
  return (e) => inScope(e) && recallProjectAdmits(e, opts.project);
}

/** A team's public rows share the places of its project's list; one reader's own store has no such cap. */
export function sharesPlaces(opts: Pick<RankRecallOptions, 'project' | 'countOthers'>): boolean {
  return opts.project !== undefined && !opts.countOthers;
}

interface StoreWindow {
  readonly rows: MemoryEntry[];
  /** Rows of other projects in the same window of an open read. */
  readonly others: readonly MemoryEntry[];
}

/** The rows one store loads for the read. */
async function storeWindow(
  store: RankRecallCtx['store'],
  { query, project, countOthers }: RankRecallOptions,
  load: RecallSearchArgs,
): Promise<StoreWindow> {
  const rowsOf = (originProjects?: readonly string[]): Promise<MemoryEntry[]> =>
    store.searchRecallEntries(query, { ...load, originProjects });
  if (project === undefined) return { rows: await rowsOf(), others: [] };
  if (!countOthers) return { rows: await rowsOf(projectNames(project)), others: [] };
  const every = await rowsOf();
  const own = every.filter((e) => recallProjectAdmits(e, project));
  const others = every.filter((e) => !recallProjectAdmits(e, project));
  // A window with room left holds each match there is. With none of the project's own, only its own
  // search can answer with its recent rows.
  const complete = others.length === 0 || (every.length < load.limit && own.length > 0);
  return { rows: complete ? own : withMissing(await rowsOf(projectNames(project)), own), others };
}

/** The read as the global store beside a folder's own takes it. */
export function inGlobal(opts: RankRecallOptions): RankRecallOptions {
  return opts.project === undefined ? opts : { ...opts, project: inGlobalStore(opts.project) };
}

/** How many `others` match the query and hold a text that `shown` does not. */
async function countMatches(
  ctx: RankRecallCtx,
  opts: RankRecallOptions,
  others: readonly MemoryEntry[],
  shown: readonly MemoryEntry[],
): Promise<number> {
  if (others.length === 0) return 0;
  const held = new Set(shown.flatMap(answerKeys));
  const matches = others.filter(holdsWordOf(opts.query)).filter(scopeAdmits(opts));
  const current = await currentRows(ctx, opts)(matches);
  return dropLaterCopies(current, (e) => e).filter((e) => !held.has(answerKey(e))).length;
}

/** The rows current for the read. At an `asOf` date that turns on when a row's successor began,
 * which is read by id from both stores: the loaded rows match the query, and it need not. */
function currentRows(
  ctx: RankRecallCtx,
  opts: RankRecallOptions,
): (rows: MemoryEntry[]) => Promise<MemoryEntry[]> {
  return async (rows) => {
    if (!opts.asOf) return currentEntries(rows, opts);
    const ids = [...new Set(rows.flatMap((e) => e.supersededBy || []))];
    const stores = [ctx.store, ...(ctx.global ? [ctx.global.store] : [])];
    const successors = await Promise.all(stores.map((s) => s.entriesByIds(ids, ctx.tenantId)));
    const current = new Set(currentEntries([...rows, ...successors.flat()], opts));
    return rows.filter((e) => current.has(e));
  };
}

export async function loadRecallPool(
  ctx: RankRecallCtx,
  opts: RankRecallOptions,
  profile: RecallProfile,
): Promise<RecallPool> {
  const { requested, loadSuperseded } = poolScope(opts);
  const load: RecallSearchArgs = {
    limit: Math.max(opts.scorerWindow ?? DEFAULT_SEARCH_CANDIDATE_LIMIT, profile.candidateFloor),
    tenantId: ctx.tenantId,
    requestedScope: requested,
    explicitScopeMode: opts.scopeMode ?? 'additive',
    includeSuperseded: loadSuperseded,
    ownScope: opts.ownScope,
    ...(opts.grants && { grants: opts.grants }),
  };
  const [own, shared] = await Promise.all([
    storeWindow(ctx.store, opts, load),
    ctx.global ? storeWindow(ctx.global.store, inGlobal(opts), load) : { rows: [], others: [] },
  ]);
  let [local, global] = [own.rows, shared.rows];
  // Public rows must not fill the window that the project's own rows need.
  if (opts.project && sharesPlaces(opts) && local.some(comesByPublicRule)) {
    const originProjects = projectNames(opts.project);
    // A search with no match answers with recent rows, which must not take places from a match.
    const found = await ctx.store.searchRecallEntries(opts.query, {
      ...load,
      originProjects,
      ownProjectOnly: true,
    });
    local = withMissing(local, found.filter(holdsWordOf(opts.query)));
  }
  const total = local.length + global.length;
  local = local.filter(poolAdmits(opts));
  global = global.filter(poolAdmits(inGlobal(opts)));
  [local, global] = await Promise.all([local, global].map(currentRows(ctx, opts)));
  const dropped = total - (local.length + global.length);
  const left = [...own.others, ...shared.others];
  const others = await countMatches(ctx, opts, left, [...local, ...global]);
  return { local, global, total, dropped, others };
}

interface PoolSearch {
  readonly pool: RecallPool;
  /** The scope the engines boost, by the profile's `scopeBoost`; undefined leaves the engine its
   * runtime scope. */
  readonly scope: string | null | undefined;
}

type EngineOptions = RankTime &
  Pick<
    HybridRankOptions,
    | 'budget'
    | 'cost'
    | 'minResults'
    | 'includeSuperseded'
    | 'asOf'
    | 'runtime'
    | 'cwd'
    | 'switches'
    | 'signal'
  >;

/** What every engine ranks under, built once so a new ranking input reaches all three search
 * modes. */
function engineOptions(ctx: RankRecallCtx, opts: SettledOptions): EngineOptions {
  return {
    budget: opts.budget,
    cost: opts.cost,
    minResults: opts.minResults,
    includeSuperseded: opts.includeSuperseded,
    asOf: opts.asOf,
    runtime: ctx.config.runtime,
    cwd: ctx.cwd,
    switches: ctx.switches,
    now: ctx.now,
    signal: ctx.signal,
  };
}

function graphStreamSearch(
  ctx: RankRecallCtx,
  opts: SettledOptions,
  graphStream: RecallGraphStream,
  { pool, scope }: PoolSearch,
): Promise<SearchResult[]> {
  const { mmr, mmrLambda } = opts;
  noteGraphStreamLimits(ctx, pool);
  // With seedCount or fewer candidates every one is a seed and the stream degrades to the 2-list
  // fusion.
  return hybridSearch(opts.query, pool.local, {
    ...engineOptions(ctx, opts),
    source: vectorSourceOf(ctx),
    mmr,
    mmrLambda,
    scope,
    scoring: 'rrf',
    graphStream: {
      weight: DEFAULT_GRAPH_STREAM_WEIGHT,
      tenantId: ctx.tenantId,
      hops: graphStream.hops,
      seedCount: graphStream.seeds,
    },
  });
}

/** Says why the graph stream will not run as asked, rather than no-op. */
function noteGraphStreamLimits(ctx: RankRecallCtx, pool: RecallPool): void {
  // Without embeddings hybridSearch falls back to BM25-only and the stream is inert.
  if (!ctx.embedderFor(ctx.config.embeddings).isAvailable()) {
    ctx.note?.(
      '[note] --graph-stream needs embeddings (rrf fusion); none available, so the graph stream is inert. Run ' +
        '`hippo embed` first.',
    );
  }
  if (ctx.global && pool.global.length > 0) {
    ctx.note?.(
      '[note] --graph-stream searches the local store only; global graph fusion is a follow-up.',
    );
  }
}

function multihopPoolSearch(
  ctx: RankRecallCtx,
  opts: SettledOptions,
  pool: RecallPool,
): SearchResult[] {
  const { cost } = opts;
  // Unlike rankBothStores below, multihop ranks one pooled list, so a shared memory's two copies
  // both compete.
  const strength = rankStrength({ switches: ctx.switches, runtime: ctx.config.runtime });
  const allEntries = oneCopyPerMemory(pool.local, pool.global, ctx.now, strength).flat();
  const globalIds = new Set(pool.global.map((e) => e.id));
  const localIds = new Set(pool.local.map((e) => e.id));
  const fromGlobal = (id: string): boolean => globalIds.has(id) && !localIds.has(id);
  const results = rankMultihop(opts.query, allEntries, {
    ...engineOptions(ctx, opts),
    cost: cost && ((r) => cost({ ...r, isGlobal: fromGlobal(r.entry.id) })),
    scope: opts.activeScope ?? null,
  });
  return results.map((r) => ({ ...r, isGlobal: fromGlobal(r.entry.id) }));
}

function poolVectorCandidates(ctx: RankRecallCtx, opts: RankRecallOptions): HybridVectorCandidates {
  const { requested, loadSuperseded } = poolScope(opts);
  const filtered = nameFilterProject(opts.project);
  return {
    tenantId: ctx.tenantId,
    scope: recallScopeFilter(requested, opts.scopeMode ?? 'additive', opts.ownScope, opts.grants),
    includeSuperseded: loadSuperseded,
    origin: filtered && projectNames(filtered),
    admit: poolAdmits(opts),
    keepCurrent: currentRows(ctx, opts),
  };
}

export async function searchPool(
  ctx: RankRecallCtx,
  opts: SettledOptions,
  pool: RecallPool,
  profile: RecallProfile,
): Promise<SearchResult[]> {
  const scope = profile.scopeBoost === 'filter' ? opts.explicitScope : opts.activeScope;
  if (profile.scoreForm === 'engine') return engineSearch(ctx, opts, { pool, scope });
  // Every loaded row that holds a query word stays, in the order of an engine the request names;
  // rows it leaves out keep their load order. A load with no match answers with recent rows.
  const ranked = opts.engineNamed ? await engineSearch(ctx, opts, { pool, scope }) : [];
  const order = withMissing(
    ranked.map((r) => r.entry),
    pool.local.filter(holdsWordOf(opts.query)),
  );
  return order.map((entry, i) => ({
    entry,
    score: 1 - i / order.length,
    bm25: 0,
    cosine: 0,
    tokens: estimateTokens(shownText(entry)),
  }));
}

/** Physics takes no MMR. An explain run under it also drops the result floor and superseded
 * rows, so its output stays steady; asOf always stays, or later rows leak. */
function physicsOptions(engine: EngineOptions, explain: boolean): EngineOptions {
  return explain ? { ...engine, minResults: undefined, includeSuperseded: undefined } : engine;
}

async function engineSearch(
  ctx: RankRecallCtx,
  opts: SettledOptions,
  poolSearch: PoolSearch,
): Promise<SearchResult[]> {
  const { pool, scope } = poolSearch;
  const { query, mmr, mmrLambda, explain } = opts;
  if (opts.graphStream) return graphStreamSearch(ctx, opts, opts.graphStream, poolSearch);
  if (opts.multihop) return multihopPoolSearch(ctx, opts, pool);
  const vectorCandidates = poolVectorCandidates(ctx, opts);
  const engine = engineOptions(ctx, opts);
  if (ctx.global && pool.global.length > 0) {
    if (opts.usePhysics) {
      ctx.note?.(
        '[note] physics ranks one store only; global memories were loaded too, so the classic ranking was used.',
      );
    }
    // The pool already holds searchBothHybrid's additive-scope load for each store, so rank it
    // rather than read both stores again.
    return rankBothStores({
      query,
      sources: {
        local: vectorSourceOf(ctx),
        global: vectorSourceOf({ ...ctx.global, embedderFor: ctx.embedderFor }),
      },
      entries: { local: pool.local, global: pool.global },
      vectorCandidates,
      globalOrigin: poolVectorCandidates(ctx, inGlobal(opts)).origin,
      options: { ...engine, explain, scope, mmr, mmrLambda, localBump: opts.localBump },
    });
  }
  const physics = opts.usePhysics ? opts.physicsConfig : null;
  const tuned = physics ? physicsOptions(engine, explain) : { ...engine, mmr, mmrLambda };
  return searchByEngine({
    source: vectorSourceOf(ctx),
    query,
    pool: pool.local,
    physics,
    options: { ...tuned, explain, scope, vectorCandidates },
  });
}

/** `results` in their order, but a public-rule row waits while such rows would pass half of the
 * places, rounded up, and another row is left. Each place keeps its score, so a later sort agrees. */
export function keepOwnPlaces(results: SearchResult[]): SearchResult[] {
  const open = results.filter((r) => comesByPublicRule(r.entry));
  const own = results.filter((r) => !comesByPublicRule(r.entry));
  if (open.length === 0 || own.length === 0) return results;
  const at = new Map(results.map((r, i) => [r, i]));
  const earlier = (a: SearchResult, b: SearchResult) => (at.get(a) ?? 0) < (at.get(b) ?? 0);
  let o = 0;
  let p = 0;
  return results.map((place, i) => {
    const room = p * 2 <= i;
    const next = o === own.length || (p < open.length && room && earlier(open[p], own[o]));
    return { ...(next ? open[p++] : own[o++]), score: place.score };
  });
}

/** `first`, then the rows of `second` that `first` does not hold. */
export function withMissing(first: MemoryEntry[], second: MemoryEntry[]): MemoryEntry[] {
  const held = new Set(first.map((e) => e.id));
  return [...first, ...second.filter((e) => !held.has(e.id))];
}
