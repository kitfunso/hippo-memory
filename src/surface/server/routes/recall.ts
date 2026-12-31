// Recall routes: /v1/memories search, assemble, drill and /v1/context.
import {
  assembleCost,
  contextCost,
  drillCost,
  noSummaryText,
} from '../../../api/context/context-render.js';
import {
  assemble,
  type AssembleOptions,
  drillDown,
  type DrillDownOptions,
  contextGet,
  contextProjectFor,
  recallProjectFor,
  recordTokens,
  retrieve,
} from '../../../api/index.js';
import { openMemory } from '../../../api/memories/open-memory.js';
import { RECALL_RECORDING } from '../../../api/recall/finish.js';
import {
  continuityJson,
  sessionEventJson,
  snapshotJson,
} from '../../../api/continuity/continuity-json.js';
import {
  httpParams,
  optionalFlagParam,
  parseContextRequest,
  parseRecallRequest,
} from '../../../api/recall/request.js';
import { shownContinuity } from '../../../api/recall/rows.js';
import { HttpError } from '../../../base/errors/http-errors.js';
import { readerMayChange, scopeReaderOf } from '../../../base/scope/recall-scope.js';
import { sendJson } from '../../http/http-util.js';
import type { AuthedRouteRequest, GroupRequest, RouteParams } from '../types.js';
import { MAX_LIST_LIMIT } from '../../../base/util/limits.js';
import {
  parseIntParam,
  parseLimitParam,
  parseNumberParam,
  validateIdSegment,
} from '../validation.js';

/** The project a read is for: the store folder's, or on a shared store the one the caller names. */
function projectOf({ ctx, query, opts }: AuthedRouteRequest): ReturnType<typeof contextProjectFor> {
  return contextProjectFor(ctx, {
    storeDir: opts.hippoRoot,
    project: query.get('project'),
    aliases: query.getAll('alias'),
  });
}

function asksCrossProject(query: URLSearchParams): boolean {
  return optionalFlagParam(httpParams(query), 'cross_project') === true;
}

// GET /v1/memories?q=...&limit=...&mode=...&scope=...&include_continuity=1&cross_project=1
export async function handleRecallMemories(req: AuthedRouteRequest): Promise<void> {
  const { res, ctx, query } = req;
  const parsed = parseRecallRequest(httpParams(query));
  const { opts: recallOpts, limit, mode, explain } = parsed;
  const result = await retrieve(ctx, {
    ...recallOpts,
    window: { ...recallOpts.window, limit },
    filter: {
      ...recallOpts.filter,
      project: recallProjectFor(ctx, projectOf(req), parsed.crossProject),
    },
    mode,
    trace: { explain, recordAs: RECALL_RECORDING.http },
  });

  sendJson(
    res,
    200,
    result.continuity
      ? { ...result, continuity: continuityJson(shownContinuity(ctx, result.continuity)) }
      : result,
  );
  return;
}

// GET /v1/sessions/:id/assemble?budget=N&freshTail=N&summarizeOlder=0|1: ordered
// AssembledContextItem[] (fresh-tail raws, summary substitutions, bio-aware budget fit). Tenant
// scope from the Bearer; default-deny on private rows; project as recall, with cross_project=1.
export async function handleAssembleSession(
  req: GroupRequest<'dagReads'>,
  { id }: RouteParams,
): Promise<void> {
  const { res, ctx, query } = req;
  validateIdSegment(id, 'session id');
  const budget = parseNumberParam(query.get('budget'), 'budget');
  const freshTailCount = parseNumberParam(query.get('freshTail'), 'freshTail', true);
  const summarizeOlder = optionalFlagParam(httpParams(query), 'summarizeOlder');
  const scopeQ = query.get('scope');
  const scope = scopeQ !== null && scopeQ.length > 0 ? scopeQ : undefined;
  const assembleExtra: Pick<
    AssembleOptions,
    'budget' | 'freshTailCount' | 'summarizeOlder' | 'scope'
  > = {};
  if (budget !== undefined) assembleExtra.budget = budget;
  if (freshTailCount !== undefined) assembleExtra.freshTailCount = freshTailCount;
  if (summarizeOlder !== undefined) assembleExtra.summarizeOlder = summarizeOlder;
  if (scope !== undefined) assembleExtra.scope = scope;
  const project = recallProjectFor(ctx, projectOf(req), asksCrossProject(query));
  const result = await assemble(ctx, id, { ...assembleExtra, project, cost: assembleCost(id) });
  await recordTokens(ctx, 'http_assemble', {
    items: result.items.length,
    tokens: result.tokens,
    sessionId: id,
  });
  sendJson(res, 200, result);
  return;
}

// GET /v1/memories/:id?project=...&cross_project=1: one memory with its facts. An id out of reach answers
// as one that never was.
export async function handleOpenMemory(
  req: AuthedRouteRequest,
  { id }: RouteParams,
): Promise<void> {
  const { res, ctx, query } = req;
  validateIdSegment(id, 'memory id');
  const project = recallProjectFor(ctx, projectOf(req), asksCrossProject(query));
  const opened = await openMemory(ctx, id, project);
  if (opened === null) throw new HttpError(404, `memory not found: ${id}`);
  sendJson(res, 200, opened);
}

// GET /v1/recall/drill/:id?limit=N&budget=N: companion to /v1/memories; the caller drills into a
// level-2 summary (RecallResultItem.isSummary) to recover the originals. Tenant-scoped via Bearer;
// default-deny on private scopes for the summary and its children; project as recall.
export async function handleDrillRecall(
  req: GroupRequest<'dagReads'>,
  { id }: RouteParams,
): Promise<void> {
  const { res, ctx, query } = req;
  validateIdSegment(id, 'summary id');
  const limitRaw = query.get('limit');
  const limit = parseNumberParam(limitRaw, 'limit');
  // Past the list ceiling the shared parser refuses, so the reply is the one every other list route
  // gives.
  if (limit !== undefined && limit > MAX_LIST_LIMIT) parseLimitParam(limitRaw);
  const budget = parseNumberParam(query.get('budget'), 'budget');
  // depth walks N levels (default 1, hard cap 10).
  const depth = parseIntParam(query.get('depth'), 'depth', 1, 10);
  const drillExtra: Pick<DrillDownOptions, 'limit' | 'budget' | 'depth'> = {};
  if (limit !== undefined) drillExtra.limit = limit;
  if (budget !== undefined) drillExtra.budget = budget;
  if (depth !== undefined) drillExtra.depth = depth;
  const crossProject = asksCrossProject(query);
  const project = recallProjectFor(ctx, projectOf(req), crossProject);
  const result = await drillDown(ctx, id, { ...drillExtra, project, cost: drillCost });
  if ('failure' in result) {
    // Leaf id maps to 422 (caller-actionable). Other cases stay as 404 to avoid leaking
    // cross-tenant existence or scope grants.
    if (result.failure === 'not_drillable') {
      throw new HttpError(422, 'Id is a leaf row, not a level-2+ summary; nothing to drill into');
    }
    const flag = crossProject ? undefined : 'cross_project=1';
    throw new HttpError(404, noSummaryText('this id', flag));
  }
  sendJson(res, 200, result);
  return;
}

// GET /v1/context: a budget-bounded ContextResult JSON, rendered by clients, not the server;
// tenant-scoped via the Bearer. Pinned-only and '*' fallback skip the recall audit emit (as
// printContext does); a real-query hybrid search emits one 'recall' row.
export async function handleGetContext(req: AuthedRouteRequest): Promise<void> {
  const { res, ctx, query } = req;
  const parsed = parseContextRequest(httpParams(query));
  const result = await contextGet(ctx, {
    ...parsed,
    currentProject: projectOf(req),
    // Clients render; the budget prices the block `hippo context` would print.
    cost: contextCost('markdown', 'observe', ctx.infra.clock()),
  });
  await recordTokens(ctx, 'http_context', { items: result.entries.length, tokens: result.tokens });
  const reader = scopeReaderOf(ctx.actor);
  sendJson(res, 200, {
    ...result,
    // Who wrote a note is for its writer and an admin, as in recall.
    entries: result.entries.map((item) =>
      readerMayChange(reader, item.entry)
        ? item
        : { ...item, entry: { ...item.entry, owner: null } },
    ),
    activeSnapshot: result.activeSnapshot && snapshotJson(result.activeSnapshot),
    recentEvents: result.recentEvents?.map(sessionEventJson),
  });
  return;
}
