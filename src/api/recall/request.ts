// The recall and context input rules in one copy, so MCP and HTTP reject the same inputs with the
// same messages. retrieveWithCliCore ranks with rankRecall under BUDGET_RANKED, then records the
// list shown once.
import { DEFAULT_RECALL_BUDGET } from '../../base/rank/search-types.js';
import { cutsLongNotes, shownEntry, withPieces } from './pieces.js';
import { BadRequestError, ForbiddenError } from '../../base/errors/api-errors.js';
import type { SearchResult } from '../../base/rank/search-types.js';
import {
  decidePlanningFallacy,
  autodebiasMode,
  detectPlanningClaim,
  type PlanningFallacyDecision,
} from '../../domain/predictions/planning-fallacy.js';
import { reportAuditWriteFailure } from '../../base/records/audit-report.js';
import type { RequiredStore, LastRecall, LastRecallWrites } from '../../base/ports/store.js';
import { type JsonValue, isJsonString } from '../../base/util/json.js';
import { MAX_ID_LEN } from '../../base/util/limits.js';
import { estimateTokens } from '../../base/util/token-text.js';
import { leadInField, shownText } from '../../base/memory/lead-in.js';
import { untrustedField } from '../../domain/trust/instruction-detect.js';
import { onlyYouField } from '../../base/scope/recall-scope.js';
import type { ContextOptions } from '../context/context-types.js';
import { readOnlyOf, type Context } from '../types.js';
import { rankCtxOf, rankRecall, type RankRecallResult, type RankSource } from './pipeline.js';
import { BUDGET_RANKED } from './profiles.js';
import {
  callerOf,
  heldIds,
  RECALL_RECORDING,
  recallAuditMetadata,
  recallAuditRow,
  recordShownRecall,
  shownRecallRows,
  strengthenOf,
} from './finish.js';
import type {
  CliCoreRanker,
  CliCoreRecall,
  RecallBoostOptions,
  RecallFilterOptions,
  CliCoreQuery,
  RecallOptions,
  RecallResult,
  RecallWindowOptions,
  ShownCliCore,
} from './types.js';
import type { AppendAuditOptions } from '../../base/ports/store/types.js';
import type { RecallTraceInput } from '../../base/ports/store/recall-writes.js';
import { rethrowIfRequestExpired } from '../../base/errors/http-errors.js';

const MAX_RECALL_LIMIT = 1000;
// recall() owns the shape rule for scorer_window (invalid_scorer_window); this cap bounds remote
// cost.
const MAX_SCORER_WINDOW = 1000;
// Bounds BM25 tokenisation cost while covering pasted error messages.
const MAX_CONTEXT_QUERY_LEN = 1024;
const RECALL_MODES = ['bm25', 'hybrid', 'physics'] as const;

/** A recall or context input the caller must fix; MCP answers it with an isError result, HTTP
 * with a 400. */
export class RecallRequestError extends BadRequestError {
  constructor(message: string) {
    super(message);
    this.name = 'RecallRequestError';
  }
}

type ParamValue = JsonValue | undefined;

/** A request's named inputs; `queryName` is the surface's name for the query text. */
export interface RequestParams {
  readonly get: (name: string) => ParamValue;
  readonly queryName: 'q' | 'query';
}

export function httpParams(query: URLSearchParams): RequestParams {
  return { get: (name) => query.get(name) ?? undefined, queryName: 'q' };
}

export function toolParams(args: Readonly<Record<string, JsonValue>>): RequestParams {
  return { get: (name) => args[name], queryName: 'query' };
}

/** The recall options every surface passes through to retrieve(); each surface adds its own
 * window limit. */
export interface SharedRecallOptions {
  readonly query: string;
  readonly window: Omit<RecallWindowOptions, 'limit'> & { readonly includeContinuity: boolean };
  readonly filter: Pick<RecallFilterOptions, 'scope'>;
  readonly boost: Pick<RecallBoostOptions, 'sessionId'>;
}

export interface ParsedRecallRequest {
  readonly opts: SharedRecallOptions;
  readonly limit: number | undefined;
  readonly mode: RecallOptions['mode'];
  readonly explain: boolean;
  readonly crossProject: boolean;
}

export type ParsedContextRequest = Pick<
  ContextOptions,
  'q' | 'budget' | 'limit' | 'pinnedOnly' | 'scope' | 'includeRecent' | 'crossProject'
>;

function numberParam(params: RequestParams, name: string): number | undefined {
  const value = params.get(name);
  return value === undefined || value === null ? undefined : Number(value);
}

function nonNegativeParam(params: RequestParams, name: string): number | undefined {
  const n = numberParam(params, name);
  if (n !== undefined && (!Number.isFinite(n) || n < 0)) {
    throw new RecallRequestError(`${name} must be a non-negative number`);
  }
  return n;
}

// Only `true`, "1" and "true" turn a flag on, so `?summarize_overflow=banana` or an empty value
// stays off.
function flagParam(params: RequestParams, name: string): boolean {
  const value = params.get(name);
  return value === true || value === '1' || value === 'true';
}

/** Absent stays undefined, so the caller's default applies; any value reads by flagParam's rule. */
export function optionalFlagParam(params: RequestParams, name: string): boolean | undefined {
  const value = params.get(name);
  return value === undefined || value === null ? undefined : flagParam(params, name);
}

function stringParam(params: RequestParams, name: string): string | undefined {
  const value = params.get(name);
  return isJsonString(value) && value.length > 0 ? value : undefined;
}

/** An id-shaped string capped at MAX_ID_LEN; empty reads as absent. */
function idParam(params: RequestParams, name: string): string | undefined {
  const value = params.get(name);
  if (isJsonString(value) && value.length > MAX_ID_LEN) {
    throw new RecallRequestError(`${name} exceeds ${MAX_ID_LEN}-character cap`);
  }
  return stringParam(params, name);
}

function limitParam(params: RequestParams): number | undefined {
  const limit = numberParam(params, 'limit');
  if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0 || limit > MAX_RECALL_LIMIT)) {
    throw new RecallRequestError(`limit must be a positive integer <= ${MAX_RECALL_LIMIT}`);
  }
  return limit;
}

function modeParam(params: RequestParams): RecallOptions['mode'] {
  const value = params.get('mode');
  if (value === undefined || value === null) return undefined;
  const mode = RECALL_MODES.find((m) => m === value);
  if (!mode) throw new RecallRequestError("mode must be 'bm25', 'hybrid', or 'physics'");
  return mode;
}

function scorerWindowParam(params: RequestParams): number | undefined {
  const scorerWindow = numberParam(params, 'scorer_window');
  if (scorerWindow !== undefined && scorerWindow > MAX_SCORER_WINDOW) {
    throw new RecallRequestError(`scorer_window must be <= ${MAX_SCORER_WINDOW}`);
  }
  return scorerWindow;
}

/** Trimmed, and absent when blank, so a whitespace id never keys a goal stack or a session ring. */
function sessionIdParam(params: RequestParams): string | undefined {
  const value = idParam(params, 'session_id');
  const trimmed = value?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Checks in a fixed order, so the first bad input is the one reported. */
export function parseRecallRequest(params: RequestParams): ParsedRecallRequest {
  const query = params.get(params.queryName);
  if (!isJsonString(query) || query.length === 0) {
    throw new RecallRequestError(`${params.queryName} is required`);
  }
  const limit = limitParam(params);
  const mode = modeParam(params);
  const scope = stringParam(params, 'scope');
  const includeContinuity = flagParam(params, 'include_continuity');
  const freshTailCount = nonNegativeParam(params, 'fresh_tail_count');
  const freshTailSessionId = idParam(params, 'fresh_tail_session_id');
  const summarizeOverflow = optionalFlagParam(params, 'summarize_overflow');
  const scorerWindow = scorerWindowParam(params);
  const sessionId = sessionIdParam(params);
  const explain = flagParam(params, 'explain');
  const crossProject = flagParam(params, 'cross_project');
  return {
    opts: {
      query,
      window: {
        includeContinuity,
        freshTailCount,
        freshTailSessionId,
        summarizeOverflow,
        scorerWindow,
      },
      filter: { scope },
      boost: { sessionId },
    },
    limit,
    mode,
    explain,
    crossProject,
  };
}

export function parseContextRequest(params: RequestParams): ParsedContextRequest {
  const qValue = params.get(params.queryName);
  const q = isJsonString(qValue) ? qValue : undefined;
  if (q !== undefined && q.length > MAX_CONTEXT_QUERY_LEN) {
    throw new RecallRequestError(
      `${params.queryName} exceeds ${MAX_CONTEXT_QUERY_LEN}-character cap`,
    );
  }
  const budget = nonNegativeParam(params, 'budget');
  const limit = numberParam(params, 'limit');
  if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) {
    throw new RecallRequestError('limit must be a positive number');
  }
  const pinnedOnly = flagParam(params, 'pinned_only');
  const scope = idParam(params, 'scope');
  const includeRecent = nonNegativeParam(params, 'include_recent');
  const crossProject = flagParam(params, 'cross_project');
  return { q, budget, limit, pinnedOnly, scope, includeRecent, crossProject };
}

/** Ranks with rankRecall under BUDGET_RANKED, then records what `core.show` prints; host admin
 * only. */
export async function retrieveWithCliCore(
  ctx: Context,
  opts: CliCoreQuery,
  core: CliCoreRanker,
): Promise<RecallResult> {
  // A CliCoreQuery carries no scope, so the scope preflight of the other rankers has nothing to
  // check here. This ranker applies the operator's scope rule and may search a second store, so no
  // bearer client may reach it.
  if (!ctx.actor.hostAdmin) {
    throw new ForbiddenError('The CLI ranking core serves the host admin only');
  }
  const store = ctx.store;
  const { query, boost } = opts;
  const cuts = cutsLongNotes(ctx.config);
  // A long note is priced by its pieces, so nothing is cut to the budget before they are picked.
  const priced = cuts ? { ...core.rank, budget: Infinity, cost: undefined } : core.rank;
  const ranking = await rankRecall(
    { ...rankCtxOf(ctx), global: rankGlobal(ctx, core.sources), note: core.note },
    { ...priced, query, boost },
    BUDGET_RANKED,
  );
  if (cuts) {
    ranking.results = withPieces(ranking.results, query, core.rank.budget ?? DEFAULT_RECALL_BUDGET);
  }
  const planning = await planningFor(ctx, store, opts.query);
  if ('inspect' in core) {
    core.inspect(ranking, planning?.output ?? {});
    return resultOf(ranking, ranking.results);
  }
  const shown = await core.show(ranking, planning?.output ?? {});
  await recordShown(ctx, {
    store,
    opts,
    core,
    done: { ranking, shown, planningAudit: planning?.audit },
  });
  const result = resultOf(ranking, shown.results);
  if (planning?.output.hint) result.planningFallacyHint = planning.output.hint;
  if (planning?.output.watching) result.planningFallacyWatching = planning.output.watching;
  return result;
}

async function planningFor(
  ctx: Context,
  store: RequiredStore,
  query: string,
): Promise<PlanningFallacyDecision | null> {
  const claim = detectPlanningClaim(query, { mode: autodebiasMode(ctx.config.runtime) });
  if (!claim) return null;
  return decidePlanningFallacy(
    claim,
    await store.planningFallacyEvidence(ctx.tenantId, claim.classQueryTokens),
    ctx.tenantId,
    ctx.actor.subject,
  );
}

function resultOf(ranking: RankRecallResult, shown: readonly SearchResult[]): RecallResult {
  const results = shown.map((r) => ({
    id: r.entry.id,
    content: shownEntry(r).content,
    ...(r.pieces && { wholeChars: r.pieces.wholeChars }),
    ...leadInField(r.entry),
    ...untrustedField(r.entry.tags),
    ...onlyYouField(r.entry.scope),
    score: r.score,
    layer: r.entry.layer,
    strength: r.entry.strength,
  }));
  return {
    results,
    total: ranking.totalCandidates + ranking.graphAdded,
    tokens: results.reduce((sum, r) => sum + estimateTokens(shownText(r)), 0),
  };
}

interface ShownCliRecall {
  readonly ranking: RankRecallResult;
  readonly shown: ShownCliCore;
  readonly planningAudit: AppendAuditOptions | undefined;
}

interface RecordShownOptions {
  readonly store: RequiredStore;
  readonly opts: CliCoreQuery;
  readonly core: CliCoreRecall;
  readonly done: ShownCliRecall;
}

/** Audit rows first: a recall they cannot be written for leaves no strengthen, trace, marker or
 * count, as under the other rankers. */
async function recordShown(
  ctx: Context,
  { store, opts, core, done }: RecordShownOptions,
): Promise<void> {
  const { ranking, shown, planningAudit } = done;
  const ids = shown.results.map((r) => r.entry.id);
  const recallRow = recallAuditRow(
    callerOf(ctx),
    'recall',
    undefined,
    recallAuditMetadata(opts.query, ids.length),
  );
  const second = secondStore(ctx, core);
  const heldElsewhere = second !== undefined ? await idsNotHeld(store, ids, ctx.tenantId) : [];
  const hintRows = shownRecallRows(
    ctx,
    { query: opts.query, sessionId: opts.boost?.sessionId },
    shown.hints,
  );
  const writes = {
    goalLog: cutsLongNotes(ctx.config)
      ? ranking.goalRecallLog.filter((row) => ids.includes(row.memoryId))
      : ranking.goalRecallLog,
    audit: [...(planningAudit ? [planningAudit] : []), ...hintRows, recallRow],
    strengthen: strengthenOf(ctx, ids),
    trace: traceOf(ctx, opts, core, shown.results),
  };
  const audited =
    !readOnlyOf(ctx) &&
    (await finishOrReport(() => finishShown(store, core.lastRecall, writes, ids.length > 0)));
  if (audited && second !== undefined) await finishSecond(ctx, second, recallRow, heldElsewhere);
  // The caller prints whether or not the record was written, so the ring and the ledger still take
  // this list; `written` holds back the count.
  await recordShownRecall(ctx, store, RECALL_RECORDING.cli, {
    query: opts.query,
    sessionId: opts.boost?.sessionId,
    ids,
    anchoredOn: shown.hints.anchoring?.memoryId,
    tokens: shown.tokens,
    ledgerSessionId: core.hostSessionId ?? null,
    written: audited,
  });
}

// The second store logs that it was searched, and strengthens only the rows the first does not
// hold.
function finishSecond(
  ctx: Context,
  second: RequiredStore,
  recallRow: AppendAuditOptions,
  heldElsewhere: string[],
): Promise<boolean> {
  return finishOrReport(() =>
    second.finishRecall({
      goalLog: [],
      audit: [recallRow],
      strengthen: strengthenOf(ctx, heldElsewhere),
    }),
  );
}

/** The second store ranked, as the caller's own store when that is the global one, so its graph
 * walks once. */
function rankGlobal(ctx: Context, sources: CliCoreRanker['sources']): RankSource | undefined {
  if (sources === undefined) return undefined;
  if (ctx.reach?.isGlobal === true) {
    return { store: ctx.store, config: ctx.config, onHippoDb: true };
  }
  return { store: sources.store, config: sources.config, onHippoDb: true };
}

/** The second store takes its own recall rows, unless the caller's store is the global one
 * already. */
function secondStore(ctx: Context, core: CliCoreRecall): RequiredStore | undefined {
  const sources = core.sources;
  return sources !== undefined && ctx.reach?.isGlobal !== true ? sources.store : undefined;
}

async function finishOrReport(finish: () => Promise<number | null | void>): Promise<boolean> {
  try {
    await finish();
    return true;
  } catch (err) {
    rethrowIfRequestExpired(err);
    reportAuditWriteFailure('recall', err);
    return false;
  }
}

async function idsNotHeld(
  store: RequiredStore,
  ids: readonly string[],
  tenantId: string,
): Promise<string[]> {
  const held = await heldIds(store, ids, tenantId);
  return ids.filter((id) => !held.has(id));
}

// An empty list is traced too, so a coverage gap still reaches the training corpus.
function traceOf(
  ctx: Context,
  opts: CliCoreQuery,
  core: CliCoreRecall,
  shown: readonly SearchResult[],
): RecallTraceInput {
  return {
    tenantId: ctx.tenantId,
    // `outcome` knows only the host's session, so a --session-id must not hide the recall from it.
    sessionId: core.hostSessionId || opts.boost?.sessionId || null,
    actor: callerOf(ctx).actor,
    pipeline: 'cli',
    query: opts.query,
    explainMode: core.rank.why === true,
    results: shown.map((r) => ({
      memoryId: r.entry.id,
      score: r.score,
      rerankSteps: r.rerankTrace,
    })),
  };
}

// A non-empty list is also the last recall, one write with its trace so `hippo outcome` never pairs
// these ids with an older trace; an empty one leaves the marker on the previous recall.
function finishShown(
  store: RequiredStore,
  lastRecall: LastRecall,
  writes: LastRecallWrites,
  marks: boolean,
): Promise<number | null | void> {
  return marks ? lastRecall.finishRecall(writes, undefined) : store.finishRecall(writes);
}
