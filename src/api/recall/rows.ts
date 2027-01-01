// What the `hippo recall` verb reads beside its ranking core: the stores it searches, the resume
// packet and the JSON rows.

import { confidenceFacets } from '../../base/memory/strength.js';
import { isPersonalScope } from '../../base/scope/recall-scope.js';
import { Layer } from '../../base/memory/entry.js';
import { savedOnField } from '../../base/memory/saved-day.js';
import { leadInField } from '../../base/memory/lead-in.js';
import type { ResultCost, SearchResult } from '../../base/rank/search-types.js';
import type { ClefSettings } from '../../base/config/config.js';
import { rerankerOf } from '../infra.js';
import { isClefModel, JEV_DEFAULT_TOP_K } from '../../domain/rerankers/hosted.js';
import { DEFAULT_RERANK_TOP_K } from '../../domain/search/rerank.js';
import type { RerankerFn } from '../../base/ports/reranker.js';
import { explainMatch } from '../../domain/search/explain.js';
import { fitBudget } from '../../domain/search/finalize.js';
import { plural } from '../../base/util/format.js';
import { estimateTokens } from '../../base/util/token-text.js';
import type { ContinuityBlock, StoreWith } from '../../base/ports/store.js';
import {
  passesCliRecallScopeFilter,
  passesScopeFilterForRecall,
} from '../../base/scope/recall-scope.js';
import { sharedStoreOf, type Context, type ContextWith } from '../types.js';
import { CONTINUITY_EVENT_LIMIT } from '../continuity/continuity.js';
import { isSuperseded } from '../../base/memory/liveness.js';

export { DEFAULT_MAX_NEIGHBORS, MAX_HOPS } from '../../domain/graph/recall.js';

/** The global store beside this one ('' when the call reaches none), whether this one is it, and
 * the boosting scope. */
export interface RecallStoreSetting {
  readonly globalRoot: string;
  readonly primaryIsGlobal: boolean;
  readonly activeScope: string | null;
}

/** Which stores a recall reads under `ctx`, with `activeScope` (an explicit scope merged with
 * the detected one), which only boosts. */
export function recallStoreSetting(ctx: Context, activeScope: string | null): RecallStoreSetting {
  return {
    globalRoot: ctx.reach?.global?.root ?? '',
    primaryIsGlobal: ctx.reach?.isGlobal ?? false,
    activeScope,
  };
}

export interface RecallRowOrigin {
  readonly globalOn: boolean;
  /** True when a ranked row came from the global store: this store is it, or the merge tagged
   * the row global. */
  readonly isGlobal: (r: SearchResult) => boolean;
}

/** Whether the call reaches a global store, and which ranked rows came from it. */
export function recallRowOrigin(ctx: Context, setting: RecallStoreSetting): RecallRowOrigin {
  const globalOn = ctx.reach?.global !== undefined;
  return {
    globalOn,
    isGlobal: (r) => setting.primaryIsGlobal || (globalOn && r.isGlobal === true),
  };
}

/** The one line that says how many matches of other projects a recall left out; `flag` shows them.
 * A search reads its best rows only, so there can be more. An agent obeys a bare "add it", so the line says when. */
export function otherProjectsLine(count: number, flag: string): string {
  return (
    `At least ${plural(count, 'match', 'matches')} in other projects not shown; they can belong to another client. ` +
    `Add ${flag} only when the user asks for another project.`
  );
}

/** How many of `query`'s search candidates the scope rule hides from a recall asking for `requested`; the read is
 *  window-capped, so this is a floor on a large store. */
export async function scopeHiddenCount(
  ctx: ContextWith<'sharing'>,
  query: string,
  global: StoreWith<'sharing'> | undefined,
  requested: string | undefined,
): Promise<number> {
  const probes = [ctx.store.sharing, global?.sharing].map(
    async (sharing) => (await sharing?.searchEntries(query, undefined, ctx.tenantId)) ?? [],
  );
  const probe = (await Promise.all(probes)).flat();
  return probe.filter((e) => !passesCliRecallScopeFilter(e.scope ?? null, requested)).length;
}

/** A recall that prints no session block. */
export const NO_SESSION: ContinuityBlock = {
  activeSnapshot: null,
  sessionHandoff: null,
  recentSessionEvents: [],
};

/** The session block a surface may print. The newest session of the global store may be any
 * folder's; a shared store keys its block by person and project. */
export function shownContinuity(ctx: Context, block: ContinuityBlock): ContinuityBlock {
  return ctx.reach?.isGlobal && !sharedStoreOf(ctx) ? NO_SESSION : block;
}

/** The active snapshot, its session's latest handoff and last five events, each kept only when
 * its scope passes. */
export async function loadScopedContinuity(
  ctx: Context,
  setting: RecallStoreSetting,
  wanted: boolean,
): Promise<ContinuityBlock> {
  if (!wanted || setting.primaryIsGlobal) {
    return NO_SESSION;
  }
  const {
    activeSnapshot: rawSnapshot,
    sessionHandoff: rawHandoff,
    recentSessionEvents: rawEvents,
  } = await ctx.store.continuity(ctx.tenantId, CONTINUITY_EVENT_LIMIT, null);
  // The same shared scope rule as api.recall; the active scope merges --scope and detectScope().
  const effectiveScope = setting.activeScope || undefined;
  const passes = (r: { scope?: string | null }): boolean =>
    passesScopeFilterForRecall(r.scope ?? null, effectiveScope);
  return {
    activeSnapshot: rawSnapshot && passes(rawSnapshot) ? rawSnapshot : null,
    sessionHandoff: rawHandoff && passes(rawHandoff) ? rawHandoff : null,
    recentSessionEvents: rawEvents.filter(passes),
  };
}

export interface RecallRerankerPick {
  readonly fn: RerankerFn;
  readonly defaultTopK: number;
}

/** The reranker `name` picks from the Context's registry and the top-k it takes by default; an
 * unknown name throws, a blank one picks none. */
export function recallRerankerPick(
  ctx: Pick<Context, 'infra'>,
  name: string,
): RecallRerankerPick | null {
  const fn = rerankerOf(ctx, name);
  if (!fn) return null;
  return {
    fn,
    defaultTopK: name === 'jev' || isClefModel(name) ? JEV_DEFAULT_TOP_K : DEFAULT_RERANK_TOP_K,
  };
}

/** A registry reranker that sends `clef` when a call names no transport of its own, for a script
 * that reranks outside a recall; a blank name picks none. */
export function rerankerWithClef(
  ctx: Pick<Context, 'infra'>,
  name: string | null | undefined,
  clef: ClefSettings,
): RerankerFn | null {
  const fn = rerankerOf(ctx, name);
  if (fn === null) return null;
  return (query, results, options) =>
    fn(query, results, { ...options, clef: options?.clef ?? clef });
}

/** How a shown list is cut to a token budget: each row by its own cost, then the rendered text
 * as a whole. */
export interface RecallFit<R> {
  /** Tokens the rows may spend: the budget less what prints ahead of them. */
  readonly room: number;
  /** Tokens the whole rendered text may spend. */
  readonly budget: number;
  /** The first `floor` rows stay whatever they cost. */
  readonly floor: number;
  readonly cost: ResultCost;
  readonly render: (rows: SearchResult[]) => R;
  /** The text `render` printed, which the budget measures. */
  readonly textOf: (rendered: R) => string;
  /** How many memories `render` printed. */
  readonly countOf: (rendered: R) => number;
}

/** Renders the ranked rows `room` holds, then drops the lowest-ranked one until the text fits
 * `budget` and holds no more memories than `oldOrder` would print, or only `floor` rows remain. */
export function fitRecall<R>(
  ranked: SearchResult[],
  fit: RecallFit<R>,
  oldOrder?: SearchResult[],
): R {
  const most = oldOrder ? fit.countOf(fitRecall(oldOrder, fit)) : Infinity;
  const fitted = fitBudget(ranked, fit.room, fit.floor, fit.cost);
  let kept = fitted.length;
  let rendered = fit.render(fitted.slice(0, kept));
  // The hints, cutoff and heading vary with the list, so the whole text is re-measured after each
  // drop.
  while (
    kept > fit.floor &&
    (fit.countOf(rendered) > most || estimateTokens(fit.textOf(rendered)) > fit.budget)
  ) {
    kept--;
    rendered = fit.render(fitted.slice(0, kept));
  }
  return rendered;
}

/** One result row; the optional keys are set in the order the JSON prints them. */
export interface RecallJsonRow {
  id: string;
  score: number;
  strength: SearchResult['entry']['strength'];
  tokens: number;
  tags: SearchResult['entry']['tags'];
  content: string;
  leadIn?: string;
  savedOn?: string;
  layer: SearchResult['entry']['layer'];
  trace_outcome?: SearchResult['entry']['traceOutcome'];
  superseded?: boolean;
  only_you?: true;
  superseded_by?: SearchResult['entry']['supersededBy'];
  graphVia?: SearchResult['graphVia'];
  confidence?: ReturnType<typeof confidenceFacets>['tier'];
  aged_out?: ReturnType<typeof confidenceFacets>['agedOut'];
  source?: 'global' | 'local';
  reason?: ReturnType<typeof explainMatch>['reason'];
  bm25?: SearchResult['bm25'];
  cosine?: SearchResult['cosine'];
  envelope?: ReturnType<typeof explainMatch>['envelope'];
  rerankTrace?: SearchResult['rerankTrace'];
}

export interface RecallJsonRowOptions {
  readonly r: SearchResult;
  readonly query: string;
  readonly showWhy: boolean;
  readonly isGlobal: boolean;
  readonly now: Date;
}

export function recallJsonRow({
  r,
  query,
  showWhy,
  isGlobal,
  now,
}: RecallJsonRowOptions): RecallJsonRow {
  const base: RecallJsonRow = {
    id: r.entry.id,
    score: r.score,
    strength: r.entry.strength,
    tokens: r.tokens,
    tags: r.entry.tags,
    content: r.entry.content,
    ...leadInField(r.entry),
    ...savedOnField(r.entry),
    ...(isPersonalScope(r.entry.scope) && { only_you: true as const }),
    layer: r.entry.layer,
  };
  if (r.entry.layer === Layer.Trace) {
    base.trace_outcome = r.entry.traceOutcome;
  }
  if (isSuperseded(r.entry)) {
    base.superseded = true;
    base.superseded_by = r.entry.supersededBy;
  }
  if (r.graphVia) {
    base.graphVia = r.graphVia;
  }
  if (showWhy) {
    const explanation = explainMatch(query, r);
    const facets = confidenceFacets(r.entry, now);
    base.confidence = facets.tier;
    base.aged_out = facets.agedOut;
    base.source = isGlobal ? 'global' : 'local';
    base.reason = explanation.reason;
    base.bm25 = r.bm25;
    base.cosine = r.cosine;
    if (explanation.envelope) {
      base.envelope = explanation.envelope;
    }
    // The ordered lifecycle re-ranking steps, so a caller can see why a row moved.
    if (r.rerankTrace && r.rerankTrace.length > 0) {
      base.rerankTrace = r.rerankTrace;
    }
  }
  return base;
}
