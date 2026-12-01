// The three arms: one request shape per recall ranker (retrieveWithCliCore, retrieve, retrieveRanking). Each returns the contents it showed, best first.

import { adminActor, retrieve, retrieveRanking, retrieveWithCliCore, type Context } from '../../dist/entry/eval-scripts.js';
import { sqliteStore } from '../../dist/store/sqlite/store.js';
import { engineFlags } from '../../dist/surface/cli/flag-values.js';
import { loadConfig } from '../../dist/host/config-file.js';
import { getReranker } from '../../dist/entry/eval-scripts.js';
import { envActiveScope as detectScope } from '../../dist/base/util/env.js';
import type { SearchResult } from '../../dist/base/rank/search-types.js';
import { getGlobalRoot } from '../../dist/host/global-store.js';
import { getHippoRoot, isInitialized } from '../../dist/host/project-identity.js';
import { resolveTenantId } from '../../dist/entry/testing.js';
import { STAGE_LABEL, stagesNotRun, type Arm, type EvalQuery } from './queries.ts';

/** Rows every arm shows and records: the HTTP default band, so the three write the same number of rows in a timed call. */
export const SHOWN_ROWS = 10;
// The CLI's default head for a registry reranker.
const RERANKER_TOP_K = 50;

// The CLI core keeps its shown list as the last recall, which a SQLite store always has; the folder rides beside it.
type SqliteContext = Context & { readonly store: ReturnType<typeof sqliteStore>; readonly hippoRoot: string };

export interface Ranked {
  readonly texts: string[];
  /** Wall time of the `retrieve()` call alone, its recording included. */
  readonly retrieveMs: number;
}

/** Ranks `q` with one arm. Call it inside the query's sandbox and cwd: the store, the global store and the path boost all follow them. */
export async function rankWith(arm: Arm, q: EvalQuery): Promise<Ranked> {
  const missing = stagesNotRun(arm, q.stages);
  if (missing.length > 0) throw new Error(`arm ${arm} cannot run ${missing.map((s) => STAGE_LABEL[s]).join(', ')} for ${q.id}`);
  const hippoRoot = getHippoRoot();
  const ctx: SqliteContext = {
    hippoRoot,
    tenantId: resolveTenantId({}),
    actor: adminActor('cli'),
    store: sqliteStore(hippoRoot, { globalRoot: getGlobalRoot() }),
    config: loadConfig(hippoRoot),
  };
  if (arm === 'A') return cliCore(ctx, q);
  return arm === 'B' ? sqlBm25(ctx, q) : showRanked(ctx, q);
}

/** Arm A: the request `hippo recall` builds, less its rendering. The budget is priced on content tokens, not printed lines. */
async function cliCore(ctx: SqliteContext, q: EvalQuery): Promise<Ranked> {
  const config = loadConfig(ctx.hippoRoot);
  const globalRoot = getGlobalRoot();
  const reranker = q.stages.reranker ? getReranker(q.stages.reranker) : null;
  let shown: readonly SearchResult[] = [];
  const [, retrieveMs] = await timed(() => retrieveWithCliCore(
    ctx,
    { query: q.text, boost: { sessionId: q.stages.sessionId ?? '', goalTag: q.stages.goalTag ?? '' } },
    {
      rank: {
        budget: q.budget,
        cost: (r) => r.tokens,
        limit: SHOWN_ROWS,
        includeSuperseded: q.stages.includeSuperseded === true,
        explicitScope: null,
        activeScope: detectScope(),
        ...engineFlags({}, config),
        multihop: config.multihop.enabled,
        explain: false,
        evcAdaptive: q.stages.evcAdaptive === true,
        filterConflicts: q.stages.filterConflicts === true,
        valueAware: q.stages.valueAware === true,
        rerankUtility: q.stages.rerankUtility === true,
        reranker: reranker ? { fn: reranker, topK: RERANKER_TOP_K } : undefined,
        salienceThreshold: q.stages.salienceThreshold,
      },
      // The CLI searches the global store as a second source whenever one exists beside the local store.
      sources: globalRoot !== ctx.hippoRoot && isInitialized(globalRoot)
        ? { root: globalRoot, store: sqliteStore(globalRoot, { globalRoot }), config: loadConfig(globalRoot) }
        : undefined,
      lastRecall: ctx.store.lastRecall,
      show: (ranking) => {
        shown = ranking.results;
        return { results: ranking.results, hints: { anchoring: null, availability: null }, tokens: ranking.results.reduce((n, r) => n + r.tokens, 0) };
      },
    },
  ));
  return { texts: shown.map((r) => r.entry.content), retrieveMs };
}

/** Arm B: `retrieve` with no mode and no ranker option, as `GET /v1/memories` calls it. */
async function sqlBm25(ctx: Context, q: EvalQuery): Promise<Ranked> {
  const [result, retrieveMs] = await timed(() =>
    retrieve(ctx, { query: q.text, window: { limit: SHOWN_ROWS }, boost: session(q) }),
  );
  return { texts: result.results.map((r) => r.content), retrieveMs };
}

/** Arm C: the options the MCP recall tool passes, with the ranked list cut to the shown rows in place of its rendering. */
async function showRanked(ctx: SqliteContext, q: EvalQuery): Promise<Ranked> {
  const mode = loadConfig(ctx.hippoRoot).physics?.enabled !== false ? 'physics' : 'hybrid';
  let shown: SearchResult[] = [];
  const [, retrieveMs] = await timed(() => retrieveRanking(
    ctx,
    {
      query: q.text,
      boost: session(q),
      window: { limit: 50 },
      mode,
      hints: { suppressAvailabilityHint: true },
      filter: { keepHeldCopies: true },
    },
    ({ ranked }) => {
      shown = ranked.slice(0, SHOWN_ROWS);
      return { ids: shown.map((r) => r.entry.id), hints: { anchoring: null, availability: null } };
    },
  ));
  return { texts: shown.map((r) => r.entry.content), retrieveMs };
}

async function timed<T>(call: () => Promise<T>): Promise<[T, number]> {
  const start = performance.now();
  const value = await call();
  return [value, performance.now() - start];
}

function session(q: EvalQuery): { sessionId?: string } {
  return q.stages.sessionId === undefined ? {} : { sessionId: q.stages.sessionId };
}
