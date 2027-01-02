// Read-side tool handlers: hippo_recall, hippo_assemble, hippo_drill and hippo_context.

import * as path from 'node:path';
import {
  drillDown as apiDrillDown,
  assemble as apiAssemble,
  contextGet as apiGetContext,
  recallProjectFor,
} from '../../api/index.js';
import { autoDetectContext } from '../../api/context/context-auto.js';
import { sharedStoreOf } from '../../api/types.js';
import { nameFilterProject, type ProjectIdentity } from '../../base/scope/project-identity.js';
import type { Machine } from '../../base/util/agent-homes.js';
import {
  assembleCost,
  assembleText,
  drillCost,
  drillText,
  noSummaryText,
  otherSessionHint,
} from '../../api/context/context-render.js';
import { mcpApiContext, ownsServerCwd, type GroupToolCall, type ToolCall } from './protocol.js';
import { toolRecallText } from './tool-recall.js';
import {
  formatMemories,
  memoriesReserve,
  snapshotPiece,
  handoffPiece,
  trailPiece,
  contextCostAt,
  memoryCostAt,
} from './tool-text.js';
import { homePlace, showChatNotes } from '../../api/recall/chat-recall.js';
import { readChatConnections, isPickedProject } from '../../host/chat-connections.js';
import { errorFields, log } from '../../base/util/log.js';
import { estimateTokens } from '../../base/util/token-text.js';
import { MAX_ID_LEN } from '../../base/util/limits.js';
import { boolArg, numberArg, stringArg } from './tool-args.js';
import { parseContextRequest, parseRecallRequest, toolParams } from '../../api/recall/request.js';

// Named shapes for optional fields each api.* call only wants when the caller supplied them: build
// `extra`, then spread once, which keeps per-field omission without the `...(cond ? { field } :
// {})` pattern.
interface AssembleExtraOptions {
  budget?: number;
  freshTailCount?: number;
  scope?: string;
}

interface DrillDownExtraOptions {
  limit?: number;
  budget?: number;
  depth?: number;
}

export async function runRecallTool({ ctx, args, hippoRoot }: ToolCall): Promise<string> {
  // MCP keeps its own band size and search mode, so limit, mode and explain are checked but not
  // passed on.
  const { opts, crossProject } = parseRecallRequest(toolParams(args));
  const today = await toolRecallText(mcpApiContext(ctx), {
    opts,
    budget: numberArg(args, 'budget') || undefined,
    project: toolProject({ ctx, hippoRoot }, crossProject),
  });
  return ctx.stdio ? today + (await savedInChatApps(ctx, hippoRoot, opts.query)) : today;
}

const CHAT_HEADING = '\n\nSaved in chat apps (outside text)\n';
// The notes of chat apps get 500 tokens of a coding tool's recall, the headings included.
const CHAT_ROOM = 500 - estimateTokens(CHAT_HEADING) - memoriesReserve(500);
const CHAT_IN_RECALL = { budget: CHAT_ROOM, floor: 0 };

/** What chat apps saved in the home store, for a coding tool in a project the person picked; else ''. */
async function savedInChatApps(ctx: ToolCall['ctx'], hippoRoot: string, query: string) {
  const home = ctx.reach?.global;
  if (!home || ctx.reach?.isGlobal) return '';
  try {
    if (!isPickedProject(readChatConnections(home.root), hippoRoot)) return '';
    const api = { ...mcpApiContext(ctx), store: home.store, config: home.config, reach: undefined };
    const now = api.infra.clock();
    const places = [await homePlace(api)];
    const { shown } = await showChatNotes(api, places, query, memoryCostAt(now), CHAT_IN_RECALL);
    return shown.length ? CHAT_HEADING + formatMemories(shown, now) : '';
  } catch (err) {
    // The coding tool's own recall must not fail for this.
    ctx.signal?.throwIfAborted();
    log.warn('recall: notes of chat apps were left out', errorFields(err));
    return '';
  }
}

/** The project a read tool keeps to. On a shared store the tool never leaves the caller's. */
function toolProject(
  { ctx, hippoRoot }: Pick<ToolCall, 'ctx' | 'hippoRoot'>,
  crossProject: boolean,
): ReturnType<typeof recallProjectFor> {
  if (sharedStoreOf(ctx)) return ctx.project;
  return recallProjectFor(
    mcpApiContext(ctx),
    ctx.project ?? localProject(hippoRoot, ownsServerCwd(ctx), ctx.infra.machine),
    crossProject,
  );
}

export async function runAssembleTool({
  args,
  ctx,
  api,
  hippoRoot,
}: GroupToolCall<'dagReads'>): Promise<string> {
  const sessionId = stringArg(args, 'session_id', MAX_ID_LEN);
  if (!sessionId) return 'No session_id provided.';
  const budget = numberArg(args, 'budget');
  const freshTailCount = numberArg(args, 'fresh_tail_count');
  const summarizeOlder = boolArg(args, 'summarize_older', true);
  const explicitScope = stringArg(args, 'scope', MAX_ID_LEN) || undefined;
  const assembleExtra: AssembleExtraOptions = {};
  if (budget !== undefined && budget > 0) assembleExtra.budget = budget;
  if (freshTailCount !== undefined && freshTailCount >= 0) {
    assembleExtra.freshTailCount = freshTailCount;
  }
  if (explicitScope !== undefined) assembleExtra.scope = explicitScope;
  const crossProject = boolArg(args, 'cross_project');
  const project = toolProject({ ctx, hippoRoot }, crossProject);
  const r = await apiAssemble(api, sessionId, {
    summarizeOlder,
    project,
    ...assembleExtra,
    cost: assembleCost(sessionId),
  });
  // The switch does nothing on a shared store, and nothing where no name filter applies.
  const narrowed = !sharedStoreOf(ctx) && nameFilterProject(project) !== undefined;
  return assembleText(r, narrowed ? otherSessionHint('cross_project: true') : undefined);
}

export async function runDrillTool({
  args,
  ctx,
  api,
  hippoRoot,
}: GroupToolCall<'dagReads'>): Promise<string> {
  const summaryId = stringArg(args, 'summary_id', MAX_ID_LEN);
  if (!summaryId) return 'No summary_id provided.';
  const limit = numberArg(args, 'limit');
  const budget = numberArg(args, 'budget');
  // The inputSchema rejects a depth outside 1..10 before this runs, so no silent clamp hides the
  // cap.
  const depth = numberArg(args, 'depth');
  const drillExtra: DrillDownExtraOptions = {};
  if (limit !== undefined && limit > 0) drillExtra.limit = limit;
  if (budget !== undefined && budget > 0) drillExtra.budget = budget;
  if (depth !== undefined) drillExtra.depth = depth;
  const crossProject = boolArg(args, 'cross_project');
  const project = toolProject({ ctx, hippoRoot }, crossProject);
  const opts = { ...drillExtra, project, cost: drillCost };
  const r = await apiDrillDown(api, summaryId, opts);
  if ('failure' in r) {
    // Only not_drillable is caller-actionable. not_found merges cross-tenant, scope-blocked and
    // missing, because telling scope_blocked apart would leak private-row existence.
    if (r.failure === 'not_drillable') {
      return `Id ${summaryId} is a leaf row, not a level-2+ summary; nothing to drill into.`;
    }
    const noHint = crossProject || sharedStoreOf(ctx);
    return noSummaryText(`id=${summaryId}`, noHint ? undefined : 'cross_project: true');
  }
  return drillText(r);
}

// The served store names the project (an HTTP daemon runs from anywhere). The global store serves
// every project, so there an owner of the server cwd is named by it.
export function localProject(
  hippoRoot: string,
  ownsCwd: boolean,
  { projectIdentity, isGlobalRoot, cwd }: Pick<Machine, 'projectIdentity' | 'isGlobalRoot' | 'cwd'>,
): ProjectIdentity {
  const storeProject = projectIdentity(path.dirname(path.resolve(hippoRoot)));
  if (!ownsCwd || cwd === undefined) return storeProject;
  return storeProject.name === '' || isGlobalRoot(hippoRoot) ? projectIdentity(cwd) : storeProject;
}

export async function runContextTool({ args, ctx, hippoRoot, config }: ToolCall): Promise<string> {
  if (sharedStoreOf(ctx) && ctx.project === undefined) {
    return 'hippo_context needs a project on a shared store; use hippo_recall';
  }
  const { budget: budgetArg, scope: exactScope } = parseContextRequest(toolParams(args));
  const budget = budgetArg ?? config.defaultContextBudget;
  if (budget === 0) return '';
  if (budget < memoriesReserve(budget)) return '';
  const ownsCwd = ownsServerCwd(ctx);
  const now = ctx.infra.clock();
  const result = await apiGetContext(mcpApiContext(ctx), {
    q:
      ctx?.project || !ownsCwd
        ? undefined
        : autoDetectContext(ctx.infra.machine.git, ctx.infra.machine.cwd),
    guessedTopic: true,
    budget,
    exactScope,
    currentProject: ctx?.project ?? localProject(hippoRoot, ownsCwd, ctx.infra.machine),
    cost: contextCostAt(now),
  });
  return (
    (result.activeSnapshot ? snapshotPiece(result.activeSnapshot) : '') +
    (result.sessionHandoff ? handoffPiece(result.sessionHandoff) : '') +
    (result.recentEvents ? trailPiece(result.recentEvents) : '') +
    formatMemories(result.entries, now)
  );
}
