// The per-prompt hook's block and ledger rows, rendered here for `hippo context` and for
// promptHookContext (a remote hook route's call). promptHookContext copies the CLI's contextGet
// flags (surface/cli/context.ts) bar `continuity` and `ownHandoffOnly`, both opt-in here.
import type { Context } from './types.js';
import type {
  ContextOptions,
  ContextResult,
  ContextResultEntry,
  ContinuityMode,
} from './context/context-types.js';
import { assembleContext } from './context/context.js';
import { notePrivateAsk, noteProjectHome } from './private-reads.js';
import { sharedStoreOf, strengthOf } from './types.js';
import type { StrengthModel } from '../base/memory/strength.js';
import { BadRequestError } from '../base/errors/api-errors.js';
import type { HippoConfig } from '../base/config/config.js';
import {
  contextBlockLines,
  contextCost,
  crossProjectLines,
  handoffSectionText,
  sessionTrailText,
  settleTokens,
  snapshotSectionText,
  userRuleLines,
} from './context/context-render.js';
import { isUserRule } from './context/user-rule.js';
import type { DeliveryRecorder } from './delivery/delivery-recorder.js';
import { MAX_ID_LEN } from '../base/util/limits.js';
import { isJsonString, type JsonValue } from '../base/util/json.js';
import {
  bookLedgerTurn,
  bookLedgerTurnPerRow,
  flushDeliveryRecorder,
  ledgerLastSent,
  ledgerReachOf,
  startDeliveryRecorder,
  takeDelivery,
  type LedgerReach,
} from './ledger-db.js';
import { errorFields, errorMessage, log } from '../base/util/log.js';
import { rethrowIfRequestExpired } from '../base/errors/http-errors.js';
import type { MemoryEntry } from '../base/memory/entry.js';
import { sessionPilotArm } from './pilot-arm.js';
import type { PilotArm } from '../base/session/pilot-arm.js';
import {
  assertCallerProject,
  MAX_PROJECT_ALIASES,
  type ProjectRef,
} from '../base/scope/project-identity.js';
import { personalScopeOf } from '../base/scope/recall-scope.js';
import { shouldSkipUnchanged } from '../base/session/skip-unchanged.js';
import type { TokenSurface, TokenUse } from '../base/ports/store/ledger.js';
import type { LastSent } from '../base/session/skip-unchanged.js';
import type { EarlyRead } from '../base/util/early-read.js';
import { hookPayloadString, isSubagentPayload } from '../base/util/hook-payload.js';
import { blockHash, estimateTokens } from '../base/util/token-text.js';
import { DEFAULT_CONTEXT_BUDGET } from './context/context.js';

export interface ContextView {
  readonly config: HippoConfig;
  readonly tenantId: string;
  readonly project: ProjectRef;
  readonly ledgerSessionId: string | undefined;
  readonly payloadSessionId: string | undefined;
  readonly pinnedOnly: boolean;
  readonly framing: string;
  readonly rec: DeliveryRecorder | null;
  readonly result: ContextResult;
  /** Heads the static block, also when the store has nothing else to show. */
  readonly headLine?: string;
  /** One line for the person, which the model does not get. */
  readonly personLine?: string;
  readonly reach: LedgerReach;
  readonly printedHash?: string | null;
  readonly envelope?: HookEnvelope;
  readonly now: Date;
  readonly strength: StrengthModel;
  readonly skipUnchanged?: boolean;
  readonly hookLastSent?: EarlyRead<LastSent | null | undefined>;
}

/** `copilot-session-start` is the Copilot harness's top-level reply, `vscode-session-start` the
 * nested one VS Code Local reads. */
export type HookEnvelope = 'user-prompt-submit' | 'copilot-session-start' | 'vscode-session-start';

/** A Copilot sessionStart reply's wrapper, picked by the sender's casing: stdin.ts keeps a
 * camelCase `sessionId`, which only the Copilot harness sends. */
export function sessionStartEnvelope(stdinText: string | undefined): HookEnvelope {
  return hookPayloadString(stdinText, 'sessionId') !== null
    ? 'copilot-session-start'
    : 'vscode-session-start';
}

function hookReply(
  envelope: HookEnvelope,
  additionalContext: string,
  systemMessage?: string,
): string {
  if (envelope === 'copilot-session-start') return JSON.stringify({ additionalContext });
  const hookEventName = envelope === 'vscode-session-start' ? 'SessionStart' : 'UserPromptSubmit';
  return JSON.stringify({
    systemMessage,
    hookSpecificOutput: { hookEventName, additionalContext },
  });
}

/** The prompt hook's reply when it has only a line for the person. */
export function personReply(systemMessage: string | undefined): string {
  return systemMessage === undefined ? '' : JSON.stringify({ systemMessage });
}

/** A hook render's stdout and the hash of the static block it carries, null when it carries
 * none. */
interface RenderedContext {
  readonly stdout: string;
  readonly staticHash: string | null;
}

const NOTHING_RENDERED: RenderedContext = Object.freeze({ stdout: '', staticHash: null });

export function hasContextData(result: ContextResult): boolean {
  return Boolean(
    result.entries.length > 0 ||
    result.activeSnapshot ||
    result.sessionHandoff ||
    (result.recentEvents && result.recentEvents.length > 0),
  );
}

export type RenderItem = { entry: MemoryEntry; score: number; tokens: number; isGlobal: boolean };

export function toRenderItems(entries: ContextResultEntry[]): RenderItem[] {
  return entries.map((r) => ({
    entry: r.entry,
    score: r.score,
    tokens: r.tokens,
    isGlobal: r.isGlobal ?? false,
  }));
}

/** The hook format's stdout, '' when nothing is sent: a skippable static block (snapshot,
 * handoff, events, pins, recent-N) and a never-skipped recall block. */
export async function additionalContextOutput(view: ContextView): Promise<string> {
  return (await renderAdditionalContext(view)).stdout;
}

function renderStaticBlock(
  view: ContextView,
  userRules: MemoryEntry[],
  staticItems: RenderItem[],
  staticCrossEntries: ContextResultEntry[],
): string {
  const { result, framing } = view;
  return settleTokens((t) =>
    [
      ...(view.headLine ? [view.headLine] : []),
      ...userRuleLines(userRules),
      ...(result.activeSnapshot
        ? [snapshotSectionText(result.activeSnapshot, result.snapshotMode ?? 'full')]
        : []),
      ...(result.sessionHandoff
        ? [handoffSectionText(result.sessionHandoff, result.handoffMode ?? 'full')]
        : []),
      ...(result.recentEvents && result.recentEvents.length > 0
        ? [sessionTrailText(result.recentEvents)]
        : []),
      // No live strength percentage, so an unchanged set of memories renders byte-identically turn
      // after turn.
      ...(staticItems.length > 0
        ? contextBlockLines(staticItems, t, framing, { now: view.now, showStrength: false })
        : []),
      ...crossProjectLines(staticCrossEntries),
    ].join('\n'),
  );
}

function renderRecallBlock(
  recallItems: RenderItem[],
  framing: ContextView['framing'],
  now: Date,
): string {
  if (recallItems.length === 0) return '';
  return settleTokens((t) =>
    contextBlockLines(recallItems, t, framing, {
      now,
      showStrength: false,
      heading: 'Prompt-Relevant Memory',
    }).join('\n'),
  );
}

interface RenderedBlocks {
  readonly userRules: MemoryEntry[];
  readonly staticItems: RenderItem[];
  readonly recallItems: RenderItem[];
  readonly staticBlock: string;
  readonly recallBlock: string;
}

/** The rows that print as the person's own rules, and the rest: a rule prints once, in its own
 * section. */
export interface UserRuleSplit {
  readonly userRules: MemoryEntry[];
  readonly others: ContextResultEntry[];
}

export function splitUserRules(
  view: Pick<ContextView, 'tenantId' | 'project' | 'result'>,
): UserRuleSplit {
  const isRule = (r: ContextResultEntry): boolean =>
    isUserRule(r.entry, {
      tenantId: view.tenantId,
      project: view.project,
      isGlobal: r.isGlobal ?? false,
    });
  return {
    userRules: view.result.entries.filter(isRule).map((r) => r.entry),
    others: view.result.entries.filter((r) => !isRule(r)),
  };
}

function renderBlocks(view: ContextView): RenderedBlocks {
  const { framing } = view;
  const { userRules, others } = splitUserRules(view);
  const staticEntries = others.filter((r) => r.category !== 'cross-project' && !r.promptRecall);
  const staticCrossEntries = others.filter(
    (r) => r.category === 'cross-project' && !r.promptRecall,
  );
  const staticItems = toRenderItems(staticEntries);
  const recallItems = toRenderItems(others.filter((r) => r.promptRecall));
  return {
    userRules,
    staticItems,
    recallItems,
    staticBlock: renderStaticBlock(view, userRules, staticItems, staticCrossEntries),
    recallBlock: renderRecallBlock(recallItems, framing, view.now),
  };
}

async function renderAdditionalContext(view: ContextView): Promise<RenderedContext> {
  const { userRules, staticItems, recallItems, staticBlock, recallBlock } = renderBlocks(view);
  const staticCount = userRules.length + staticItems.length;
  const recallCount = recallItems.length;
  const sent = await deliverBlocks(view, { staticBlock, staticCount, recallBlock, recallCount });
  if (!sent.text) return { ...NOTHING_RENDERED, stdout: personReply(view.personLine) };
  return {
    stdout: hookReply(view.envelope ?? 'user-prompt-submit', sent.text, view.personLine),
    staticHash: sent.staticHash,
  };
}

const PROJECT_MEMORY_HEADING = '## Project Memory';
const RECALL_HEADING = '## Prompt-Relevant Memory';

export async function claudeHookText(
  view: ContextView,
  recall: ContextResult | undefined,
): Promise<string> {
  const pins = renderBlocks(view);
  const cut = pins.staticBlock.indexOf(PROJECT_MEMORY_HEADING);
  const staticBlock = cut > 0 ? pins.staticBlock.slice(cut) : pins.staticBlock;
  const staticCount = (cut > 0 ? 0 : pins.userRules.length) + pins.staticItems.length;
  if (cut > 0 && pins.userRules.length > 0) view.rec?.unsent(pins.userRules.map((e) => e.id));
  const recalled = recall && renderBlocks({ ...view, result: recall });
  const recallCut = recalled ? recalled.recallBlock.indexOf(RECALL_HEADING) : -1;
  const recallBlock =
    recalled && recallCut >= 0 ? recalled.recallBlock.slice(recallCut).trim() : '';
  const recallItems = recallBlock ? (recalled?.recallItems ?? []) : [];
  if (recallItems.length > 0) view.rec?.recalled(recallItems);
  const recallCount = recallItems.length;
  return (await deliverBlocks(view, { staticBlock, staticCount, recallBlock, recallCount })).text;
}

interface HookBlocks {
  readonly staticBlock: string;
  readonly staticCount: number;
  readonly recallBlock: string;
  readonly recallCount: number;
}

interface DeliveredBlocks {
  readonly text: string;
  readonly staticHash: string | null;
}

const NOTHING_DELIVERED: DeliveredBlocks = Object.freeze({ text: '', staticHash: null });

async function deliverBlocks(view: ContextView, blocks: HookBlocks): Promise<DeliveredBlocks> {
  const { rec } = view;
  const { staticBlock, staticCount, recallBlock, recallCount } = blocks;
  if (!staticBlock.trim() && !recallBlock.trim()) {
    rec?.delivered({ state: 'empty' });
    return NOTHING_DELIVERED;
  }

  const surface: TokenSurface = view.pinnedOnly ? 'hook' : 'context';
  const skip =
    staticBlock.trim().length > 0
      ? await skipUnchangedStatic({ view, surface, staticBlock, recallBlock, staticCount })
      : undefined;
  const sendStatic = staticBlock.trim().length > 0 && skip === undefined;

  const finalStatic = sendStatic ? staticBlock : '';
  const additionalContext =
    finalStatic && recallBlock
      ? `${finalStatic}

${recallBlock}`
      : finalStatic || recallBlock;
  const staticReused = !sendStatic && staticBlock.trim().length > 0;
  if (!additionalContext.trim()) {
    rec?.delivered({ state: 'reused', staticHash: blockHash(staticBlock), staticReused });
    if (skip !== undefined) {
      await bestEffortBooking(() =>
        bookLedgerTurn({ uses: [skip], delivery: takeDelivery(rec) }, view.reach),
      );
    }
    return NOTHING_DELIVERED;
  }

  rec?.delivered({
    state: staticReused ? 'reused-recall-sent' : 'sent',
    staticHash: staticBlock.trim() ? blockHash(staticBlock) : null,
    recallHash: recallBlock ? blockHash(recallBlock) : null,
    emittedText: additionalContext,
    staticReused,
  });
  await recordAdditionalContextRows(
    view,
    surface,
    { text: finalStatic, items: staticCount },
    { text: recallBlock, items: recallCount },
    skip,
  );
  return { text: additionalContext, staticHash: finalStatic ? blockHash(finalStatic) : null };
}

interface SkipUnchangedStaticOptions {
  readonly view: ContextView;
  readonly surface: TokenSurface;
  readonly staticBlock: string;
  readonly recallBlock: string;
  readonly staticCount: number;
}

async function skipUnchangedStatic({
  view,
  surface,
  staticBlock,
  recallBlock,
  staticCount,
}: SkipUnchangedStaticOptions): Promise<TokenUse | undefined> {
  const { payloadSessionId, rec } = view;
  if (!view.pinnedOnly || payloadSessionId === undefined) return undefined;
  if (view.skipUnchanged === false) return undefined;
  if (view.envelope === 'copilot-session-start' || view.envelope === 'vscode-session-start') {
    return undefined;
  }
  const injectCfg = view.config.pinnedInject;
  if (injectCfg.skipUnchanged === false) return undefined;
  const staticHash = blockHash(staticBlock);
  if (view.printedHash !== undefined && view.printedHash !== staticHash) return undefined;
  const early =
    view.hookLastSent !== undefined && surface === 'hook'
      ? await view.hookLastSent.take()
      : undefined;
  const last =
    early !== undefined
      ? early
      : await ledgerLastSent(view.tenantId, payloadSessionId, surface, view.reach);
  if (!shouldSkipUnchanged(last ?? null, staticHash, injectCfg.refreshTurns)) return undefined;
  if (!recallBlock.trim()) rec?.delivered({ state: 'reused', staticHash, staticReused: true });
  return {
    tenantId: view.tenantId,
    sessionId: payloadSessionId,
    surface,
    event: 'skip',
    items: staticCount,
    tokens: estimateTokens(staticBlock),
    hash: staticHash,
  };
}

interface InjectedBlock {
  readonly text: string;
  readonly items: number;
}

/** One connection for every row; a failed row is logged and the others still land, because a
 * ledger failure must not break the hook. */
async function recordAdditionalContextRows(
  view: ContextView,
  surface: TokenSurface,
  staticPart: InjectedBlock,
  recallPart: InjectedBlock,
  skip: TokenUse | undefined,
): Promise<void> {
  const row = (part: InjectedBlock, on: TokenSurface): TokenUse => ({
    tenantId: view.tenantId,
    sessionId: view.ledgerSessionId,
    surface: on,
    event: 'inject',
    items: part.items,
    tokens: estimateTokens(part.text),
    hash: blockHash(part.text),
  });
  await bestEffortBooking(() =>
    bookLedgerTurnPerRow(
      {
        uses: [
          ...(skip ? [skip] : []),
          ...(staticPart.text ? [row(staticPart, surface)] : []),
          ...(recallPart.text ? [row(recallPart, 'hook_recall')] : []),
        ],
        delivery: takeDelivery(view.rec),
      },
      view.reach,
    ),
  );
}

// The flags HIPPO_PINNED_INJECT_COMMAND gives the local hook; the CLI parity test fails if the two
// drift.
const HOOK_INCLUDE_RECENT = 5;
const HOOK_BUDGET = DEFAULT_CONTEXT_BUDGET;
const HOOK_FRAMING = 'observe';
/** The agent hears a wish for privacy in any words; hippo knows only some. */
const TEAM_LINE =
  "Project memory (hippo), shared with this project's team: when the person says, in any words, that " +
  'something is only for them, save it with hippo_remember and personal: true.';

// blockHash's shape (token-ledger.ts).
const BLOCK_HASH_RE = /^[0-9a-f]{16}$/;

/**
 * The project a hook caller runs in: its id, the folder name its older rows carry, and any other
 * names it resolves to.
 */
export interface CallerProject {
  readonly name: string;
  readonly legacyName: string;
  readonly aliases?: readonly string[];
  /** The read is of the project's own store, whose rows are its own under any name. */
  readonly inOwnStore?: true;
}

export interface PromptHookRequest {
  readonly sessionId: string;
  readonly project: CallerProject;
  readonly payload?: Readonly<Record<string, JsonValue>>;
  /** The staticHash of the last reply whose stdout the caller printed in this session; absent,
   * the block is always sent. */
  readonly printedHash?: string;
}

export interface PromptHookOptions {
  /** The store serves many people, so the caller is not its owner: no global store, no user-global recent rows, task
   *  state only for the caller's own owner and project, and no ledger rows outside this store. */
  readonly sharedStore?: true;
  /** Default 'full': a pointer names a command that cannot reach this store, so the caller opts in. */
  readonly continuity?: ContinuityMode;
  /** Default off, so the published default keeps another session's handoff; the caller opts in as the CLI hook does. */
  readonly ownHandoffOnly?: true;
}

/** The caps on a hook caller's session id and project names, so a caller other than an HTTP
 * route is bounded too. */
export function assertCallerIds(sessionId: string, project: CallerProject): void {
  const { name, legacyName, aliases = [] } = project;
  if (aliases.length > MAX_PROJECT_ALIASES) {
    throw new BadRequestError(`project aliases: at most ${MAX_PROJECT_ALIASES}`);
  }
  if ([sessionId, name, legacyName, ...aliases].some((v) => v.length > MAX_ID_LEN)) {
    throw new BadRequestError(
      `session id and project names: at most ${MAX_ID_LEN} characters each`,
    );
  }
}

function assertPromptHookRequest(req: PromptHookRequest): void {
  assertCallerIds(req.sessionId, req.project);
  if (req.printedHash !== undefined && !BLOCK_HASH_RE.test(req.printedHash)) {
    throw new BadRequestError('printed hash: 16 lowercase hex characters');
  }
}

/** The text `hippo context --pinned-only --include-recent 5 --format additional-context` prints
 * for this session, read on `ctx`'s store for its project, except that it picks memories by shared
 * words only, never by meaning. Omits an unchanged static block only
 * when `printedHash` matches; `arm` is the ledger arm (`hippo` or `holdout`, null at rate 0); a
 * holdout gets empty stdout. `staticHash` is the hash to echo back (null with no static block, a
 * sub-agent or a holdout). Scope detection is CLI-only; the delivery-ledger row is booked as the
 * CLI hook books its own, never for a sub-agent, and on a shared store only in that store. Throws
 * BadRequestError past the input caps, and on a shared store for a project assertCallerProject
 * refuses, before any arm is booked. */
export async function buildPromptHookContext(
  ctx: Context,
  req: PromptHookRequest,
  opts: PromptHookOptions = {},
): Promise<PromptHookReply> {
  assertPromptHookRequest(req);
  if (opts.sharedStore || sharedStoreOf(ctx)) assertCallerProject(req.project);
  const subagent = req.payload !== undefined && isSubagentPayload(JSON.stringify(req.payload));
  if (!subagent) await noteAsk(ctx, req.payload?.prompt);
  const rec = subagent ? null : await forwardedRecorder(ctx, req, opts.sharedStore);
  const reply = await promptHookReply(ctx, req, opts, { subagent, rec });
  await flushForwardedDelivery(rec);
  return reply;
}

/** Records it before the reply, and so before any save of this turn, when the person asks for
 * privacy. Loaded here, as only a store of many people needs it. */
async function noteAsk(ctx: Context, prompt: JsonValue | undefined): Promise<void> {
  if (!isJsonString(prompt) || !sharedStoreOf(ctx)) return;
  const { asksPrivate } = await import('./private-asks.js');
  if (asksPrivate(prompt)) await notePrivateAsk(ctx);
}

interface PromptHookReply {
  arm: PilotArm | null;
  stdout: string;
  staticHash: string | null;
}

async function forwardedRecorder(
  ctx: Context,
  { sessionId, payload }: PromptHookRequest,
  shared: true | undefined,
): Promise<DeliveryRecorder | null> {
  const stdinText = JSON.stringify({ ...payload, session_id: sessionId });
  return startDeliveryRecorder(ctx, {
    stdinText,
    runtime: 'claude-code',
    eventType: 'prompt-submit',
    envSessionId: sessionId,
    shared,
  });
}

async function flushForwardedDelivery(rec: DeliveryRecorder | null): Promise<void> {
  await bestEffortBooking(() => flushDeliveryRecorder(rec));
}

async function bestEffortBooking(book: () => Promise<void>): Promise<void> {
  try {
    await book();
  } catch (error) {
    rethrowIfRequestExpired(error);
    log.warn(`delivery ledger write failed: ${errorMessage(error)}`, errorFields(error));
  }
}

interface ReplyParts {
  readonly subagent: boolean;
  readonly rec: DeliveryRecorder | null;
}

async function promptHookReply(
  ctx: Context,
  req: PromptHookRequest,
  opts: PromptHookOptions,
  { subagent, rec }: ReplyParts,
): Promise<PromptHookReply> {
  const ledgerSessionId = subagent ? undefined : req.sessionId;
  const reach = ledgerReachOf(ctx, opts.sharedStore);
  const armOpts = { reach, ownTenantOnly: true };
  const arm = await sessionPilotArm(ctx.tenantId, req.sessionId, !subagent, armOpts);
  if (arm === 'holdout') {
    // It shows no memory, but its own talk is saved later.
    await noteProjectHome(ctx, req.project);
    rec?.disabled();
    return { arm, ...NOTHING_RENDERED };
  }
  const now = ctx.infra.clock();
  const result = await assembleContext(ctx, hookContextOptions(req, now, opts, rec));
  const headLine =
    !subagent && sharedStoreOf(ctx) && personalScopeOf(ctx.actor) !== null ? TEAM_LINE : undefined;
  if (!hasContextData(result) && !headLine) {
    rec?.delivered({ state: 'empty' });
    return { arm, ...NOTHING_RENDERED };
  }
  const rendered = await renderAdditionalContext({
    config: ctx.config,
    tenantId: ctx.tenantId,
    project: req.project,
    ledgerSessionId,
    payloadSessionId: ledgerSessionId,
    pinnedOnly: true,
    framing: HOOK_FRAMING,
    rec,
    result,
    headLine,
    reach,
    printedHash: req.printedHash ?? null,
    now,
    strength: strengthOf(ctx),
  });
  return { arm, stdout: rendered.stdout, staticHash: subagent ? null : rendered.staticHash };
}

function hookContextOptions(
  req: PromptHookRequest,
  now: Date,
  { sharedStore, continuity, ownHandoffOnly }: PromptHookOptions,
  rec: DeliveryRecorder | null,
): ContextOptions {
  const prompt = req.payload?.prompt;
  return {
    budget: HOOK_BUDGET,
    pinnedOnly: true,
    includeRecent: HOOK_INCLUDE_RECENT,
    // The project comes from the caller, never from where the store sits or the daemon's cwd.
    currentProject: req.project,
    currentSessionId: req.sessionId,
    prompt: isJsonString(prompt) ? prompt : undefined,
    cost: contextCost('additional-context', HOOK_FRAMING, now),
    sharedStore,
    continuity: continuity ?? 'full',
    ownHandoffOnly,
    deliveryObserver: rec ?? undefined,
  };
}
