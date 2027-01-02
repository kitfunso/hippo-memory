// The `hippo context` verb, which the per-prompt hook also runs; main() loads it lazily from the
// command table.

import { envActiveScope, noModelLine } from '../../base/util/env.js';
import { log } from '../../base/util/log.js';
import type { DeliveryRecorder } from '../../api/delivery/delivery-recorder.js';
import { estimateTokens } from '../../base/util/token-text.js';
import { autoDetectContext } from '../../api/context/context-auto.js';
import { bookLedgerTurn, ledgerReachOf } from '../../api/ledger-db.js';
import { readHookStdin } from './stdin.js';
import { DEFAULT_CONTEXT_BUDGET, contextGet } from '../../api/context/context.js';
import { NO_QUERY } from '../../api/context/context-plan.js';
import type { ContextOptions, ContextResult } from '../../api/context/context-types.js';
import { cliApiContext, cliHookRequest, type CliContext } from './api-context.js';
import { renderAmbientSummary } from '../../base/memory/ambient.js';
import { savedOnField } from '../../base/memory/saved-day.js';
import { leadInField } from '../../base/memory/lead-in.js';
import { strengthOf, type Context } from '../../api/types.js';
import {
  contextBlockLines,
  contextCost,
  crossProjectLines,
  settleTokens,
  userRuleLines,
} from '../../api/context/context-render.js';
import {
  additionalContextOutput,
  type ContextView,
  type HookEnvelope,
  hasContextData,
  personReply,
  sessionStartEnvelope,
  splitUserRules,
  toRenderItems,
} from '../../api/prompt-hook.js';
import type { ProjectRef } from '../../base/scope/project-identity.js';
import { flushDeliveryRecorder, startDeliveryRecorder, takeDelivery } from '../../api/ledger-db.js';
import {
  type CliFlags,
  type CommandContext,
  boolFlag,
  parseBudgetFlag,
  parseCountFlag,
  parseLimitFlag,
  stringFlagOrExit,
} from './flag-values.js';
import { fail } from './exit.js';
import { requireInit, workingFolder } from './shared.js';
import { continuityTexts } from './print.js';
import { sessionEventJson, snapshotJson } from '../../api/continuity/continuity-json.js';
import {
  hostSessionId,
  hookStoreRoot,
  hookRuntime,
  payloadCwdRoot,
  inPilotHoldout,
} from './hook-runtime.js';
import { hookContextSession, type ContextSession } from '../../base/session/hook-session.js';
import { cliGlobalRoot } from './cli-global.js';
import { askingServerFirst } from './server-query-vector.js';

/** Past this long after process start the hook skips the model load and ranks by words. */
const MODEL_LOAD_WITHIN_MS = 1_000;
// An older install kills the hook at 5 s, and the pins go with it.
const MODEL_ANSWER_WITHIN_MS = 4_000;

type PrintContextOptions = Omit<RenderContextOptions, 'rec'>;

async function printContext({
  hippoRoot,
  tenantId,
  args,
  flags,
  stdinText,
  personLine,
}: PrintContextOptions): Promise<void> {
  const rec = await startDeliveryRecorder(cliApiContext(hippoRoot, tenantId), {
    stdinText,
    runtime: hookRuntime(flags),
    eventType: boolFlag(flags, 'pinned-only') ? undefined : 'context',
    envSessionId: hostSessionId(),
  });
  // No try/finally: a render throw keeps its own exit code and writes no event.
  await renderContext({ hippoRoot, tenantId, args, flags, stdinText, personLine, rec });
  await flushDeliveryRecorder(rec);
}

interface ContextGate {
  readonly pinnedOnly: boolean;
  readonly session: ContextSession;
  readonly budget: number;
}

interface ContextGateOptions {
  readonly hippoRoot: string;
  readonly resolvedTenant: string;
  readonly flags: CliFlags;
  readonly stdinText: string | undefined;
  readonly rec: DeliveryRecorder | null;
}

/** Null when this call renders nothing: the pilot holdout arm, or a budget of zero. */
async function contextGate({
  hippoRoot,
  resolvedTenant,
  flags,
  stdinText,
  rec,
}: ContextGateOptions): Promise<ContextGate | null> {
  // --pinned-only fires on every prompt, even where no local .hippo exists, so it skips requireInit
  // and contextGet falls back to global-only.
  const pinnedOnly = boolFlag(flags, 'pinned-only');
  if (!pinnedOnly) {
    requireInit(hippoRoot);
  }

  const session = resolveContextSession(stdinText);
  const { currentSessionId, payloadSessionId } = session;

  // The pilot arm is booked at the first hook call whatever the flags, so the holdout sees no
  // budget or content branch.
  if (
    await inPilotHoldout(hippoRoot, resolvedTenant, currentSessionId, {
      write: payloadSessionId !== undefined,
    })
  ) {
    rec?.disabled();
    return null;
  }

  const budget = parseBudgetFlag(flags, DEFAULT_CONTEXT_BUDGET);
  if (budget <= 0) {
    rec?.disabled();
    return null;
  }
  return { pinnedOnly, session, budget };
}

interface RenderContextOptions {
  hippoRoot: string;
  tenantId: string;
  args: string[];
  flags: CliFlags;
  stdinText: string | undefined;
  /** What the prompt hook tells the person. */
  personLine: string | undefined;
  rec: DeliveryRecorder | null;
}

const FORMATS = ['markdown', 'json', 'additional-context', 'copilot'];
const FRAMINGS = ['observe', 'suggest', 'assert'];
const NOTHING: ContextResult = { entries: [], tokens: 0 };

/** The flag's value, or the first of `values` when it is absent. */
function oneOf(flags: CliFlags, name: string, values: readonly string[]): string {
  const value = stringFlagOrExit(flags, name) ?? values[0]!;
  if (!values.includes(value)) {
    fail(`Unknown --${name} "${value}". Use one of: ${values.join(', ')}.`);
  }
  return value;
}

async function renderContext(options: RenderContextOptions): Promise<void> {
  const { hippoRoot, tenantId: resolvedTenant, args, flags, stdinText, personLine, rec } = options;
  const format = oneOf(flags, 'format', FORMATS);
  const framing = oneOf(flags, 'framing', FRAMINGS);
  const gate = await contextGate({ hippoRoot, resolvedTenant, flags, stdinText, rec });
  if (gate === null) {
    if (format === 'json') console.log(contextJson(NOTHING, args.join(' ').trim()));
    else process.stdout.write(personReply(personLine));
    return;
  }
  const { pinnedOnly, session, budget } = gate;

  const ctx = hookContext(cliApiContext(hippoRoot, resolvedTenant), gate);
  const typed = args.join(' ').trim();
  const query =
    !typed && boolFlag(flags, 'auto') ? autoDetectContext(ctx.infra.machine.git) : typed;
  const now = ctx.infra.clock();
  const skipUnchanged = boolFlag(flags, 'no-skip-unchanged') ? false : undefined;
  const input: ContextOptsInput = {
    query,
    guessedTopic: typed === '',
    budget,
    pinnedOnly,
    format,
    framing,
    session,
    rec,
    now,
    skipUnchanged,
  };

  const opts = buildContextOpts(flags, input, ctx);
  if (opts.askModelBy !== undefined) warnCheckWithoutModel(ctx);
  const result = await contextGet(ctx, opts);
  if (!hasContextData(result)) {
    rec?.delivered({ state: 'empty' });
    if (format === 'json') console.log(contextJson(result, query));
    else process.stdout.write(personReply(personLine));
    return;
  }

  const envelope = format === 'copilot' ? sessionStartEnvelope(stdinText) : undefined;
  const view = contextView(ctx, input, result, envelope, opts.currentProject);
  await renderContextView({ ...view, personLine }, format, query);
}

/** The check is asked for and nothing can answer it. */
function warnCheckWithoutModel({ config, infra }: CliContext): void {
  if (!config.smallModel.checkRecall || infra.llm !== undefined) return;
  const line = noModelLine('smallModel.checkRecall is true', 'note check');
  log.once('small-model-check-recall', 'warn', line);
}

/** The prompt hook's Context: a server that already holds the model saves it the load. */
function hookContext(ctx: CliContext, { pinnedOnly, session }: ContextGate): CliContext {
  if (!pinnedOnly || session.prompt === undefined) return ctx;
  const embedderFor = askingServerFirst(ctx.infra.embedderFor, ctx.hippoRoot);
  return { ...ctx, infra: { ...ctx.infra, embedderFor } };
}

function contextView(
  ctx: Context,
  input: ContextOptsInput,
  result: ContextResult,
  envelope: HookEnvelope | undefined,
  project: ProjectRef,
): ContextView {
  return {
    config: ctx.config,
    tenantId: ctx.tenantId,
    project,
    ledgerSessionId: input.session.ledgerSessionId,
    payloadSessionId: input.session.payloadSessionId,
    pinnedOnly: input.pinnedOnly,
    framing: input.framing,
    rec: input.rec,
    result,
    reach: ledgerReachOf(ctx),
    envelope,
    now: input.now,
    strength: strengthOf(ctx),
    skipUnchanged: input.skipUnchanged,
  };
}

async function renderContextView(view: ContextView, format: string, query: string): Promise<void> {
  if (format === 'json') {
    await renderContextJson(view, query);
  } else if (format === 'additional-context' || format === 'copilot') {
    const stdout = await additionalContextOutput(view);
    if (stdout) process.stdout.write(stdout);
  } else {
    await renderContextMarkdown(view);
  }
}

export function resolveContextSession(stdinText: string | undefined): ContextSession {
  return hookContextSession(stdinText, hostSessionId());
}

interface ContextOptsInput {
  readonly query: string;
  readonly guessedTopic: boolean;
  readonly budget: number;
  readonly pinnedOnly: boolean;
  readonly format: string;
  readonly framing: string;
  readonly session: ContextSession;
  readonly rec: DeliveryRecorder | null;
  readonly now: Date;
  readonly skipUnchanged?: boolean;
}

function buildContextOpts(
  flags: CliFlags,
  input: ContextOptsInput,
  ctx: CliContext,
): ContextOptions {
  // Scope detection uses cwd, so it is resolved here and passed in via opts.scope.
  const ctxExplicitScope = stringFlagOrExit(flags, 'scope') ?? null;
  const ctxActiveScope = ctxExplicitScope || envActiveScope();
  // --cross-project re-includes other-project memories, rendered under their own section.
  const crossProject = boolFlag(flags, 'cross-project');
  // Only the prompt hook's payload carries a prompt, and the person waits on that hook.
  const promptHook = input.pinnedOnly && input.session.prompt !== undefined;
  return {
    q: input.query,
    guessedTopic: input.guessedTopic,
    budget: input.budget,
    limit: parseLimitFlag(flags, 'limit'),
    pinnedOnly: input.pinnedOnly,
    scope: ctxActiveScope ?? undefined,
    includeRecent: parseCountFlag(flags, 'include-recent'),
    crossProject,
    currentProject: ctx.infra.machine.projectIdentity(workingFolder(ctx)),
    currentSessionId: input.session.currentSessionId,
    prompt: input.session.prompt,
    loadModelBy: promptHook ? performance.timeOrigin + MODEL_LOAD_WITHIN_MS : undefined,
    askModelBy: promptHook ? performance.timeOrigin + MODEL_ANSWER_WITHIN_MS : undefined,
    // JSON stays whole for the programs that parse it; every text format points to another session's state.
    continuity: input.format === 'json' ? 'full' : 'pointer',
    // Only the per-prompt hook text; copilot's session start is its one injection, so it keeps the pointer.
    ownHandoffOnly: input.pinnedOnly && input.format === 'additional-context',
    // JSON is budgeted as the markdown it stands for, so one budget picks the same memories in
    // every format.
    cost: contextCost(
      input.format === 'additional-context' || input.format === 'copilot'
        ? 'additional-context'
        : 'markdown',
      input.framing,
      input.now,
    ),
    deliveryObserver: input.rec ?? undefined,
  };
}

/** Books one inject turn: the JSON and markdown renders differ only in the item count and the
 * token figure. */
async function bookContextInject(view: ContextView, items: number, tokens: number): Promise<void> {
  const uses = [
    {
      tenantId: view.tenantId,
      sessionId: view.ledgerSessionId,
      surface: view.pinnedOnly ? ('hook' as const) : ('context' as const),
      event: 'inject' as const,
      items,
      tokens,
    },
  ];
  await bookLedgerTurn({ uses, delivery: takeDelivery(view.rec) }, view.reach);
}

function contextJson(result: ContextResult, query: string): string {
  const memories = result.entries.map((r) => ({
    id: r.entry.id,
    score: r.score,
    strength: r.entry.strength,
    tags: r.entry.tags,
    confidence: r.entry.confidence,
    content: r.entry.content,
    ...leadInField(r.entry),
    ...savedOnField(r.entry),
    global: r.isGlobal ?? false,
    origin: r.origin ?? null,
    category: r.category ?? null,
  }));
  return JSON.stringify({
    query: query || NO_QUERY,
    activeSnapshot: result.activeSnapshot ? snapshotJson(result.activeSnapshot) : null,
    sessionHandoff: result.sessionHandoff ?? null,
    recentSessionEvents: (result.recentEvents ?? []).map(sessionEventJson),
    memories,
    tokens: result.tokens,
  });
}

async function renderContextJson(view: ContextView, query: string): Promise<void> {
  const { result, rec } = view;
  const jsonText = contextJson(result, query);
  console.log(jsonText);
  rec?.delivered({ state: 'sent', emittedText: `${jsonText}\n` });
  await bookContextInject(view, result.entries.length, estimateTokens(jsonText));
}

/** The default format; the header figure counts the whole block, sections included, as the
 * ledger does. */
async function renderContextMarkdown(view: ContextView): Promise<void> {
  const { result, rec, framing } = view;
  const { userRules, others } = splitUserRules(view);
  // Cross-project inclusions get their own section so they never masquerade as project memory.
  const renderItems = toRenderItems(others.filter((r) => r.category !== 'cross-project'));
  const crossEntries = others.filter((r) => r.category === 'cross-project');
  const text = settleTokens((t) => {
    const lines = [
      ...userRuleLines(userRules),
      ...continuityTexts(result.activeSnapshot, result.sessionHandoff, result.recentEvents, result),
    ];
    if (renderItems.length > 0) {
      lines.push(
        ...contextBlockLines(renderItems, t, framing, { now: view.now, strength: view.strength }),
      );
    }
    lines.push(...crossProjectLines(crossEntries));
    if (result.ambientState) lines.push(`\n${renderAmbientSummary(result.ambientState)}`);
    return lines.join('\n');
  });
  if (text.length > 0) console.log(text);
  rec?.delivered(
    text.length > 0 ? { state: 'sent', emittedText: `${text}\n` } : { state: 'empty' },
  );
  await bookContextInject(view, userRules.length + renderItems.length, estimateTokens(text));
}

/** Marks the chat before anything of this turn is saved, when the person asks for privacy. Loaded
 * only for a prompt, so every other context call starts without it. */
async function notePrivacy(
  stdinText: string | undefined,
  root: string,
  flags: CliFlags,
): Promise<string | undefined> {
  const { prompt, payloadSessionId } = resolveContextSession(stdinText);
  if (prompt === undefined || payloadSessionId === undefined) return undefined;
  const { asksPrivate } = await import('../../api/private-asks.js');
  if (!asksPrivate(prompt)) return undefined;
  const { notePrivateAsk } = await import('./private-store.js');
  const line = notePrivateAsk(payloadSessionId, root);
  // Any other format is text for the model alone.
  return stringFlagOrExit(flags, 'format') === 'additional-context' ? line : undefined;
}

export async function handleContext({
  hippoRoot,
  tenantId,
  args,
  flags,
}: CommandContext): Promise<void> {
  const { text: stdinText } = await readHookStdin();
  const root = payloadCwdRoot(hippoRoot, stdinText, hookRuntime(flags));
  const personLine = await notePrivacy(stdinText, root, flags);
  // Inside the request, so the look for old notes and the read share one open store.
  await cliHookRequest(() => {
    const storeRoot = boolFlag(flags, 'global') ? cliGlobalRoot() : hookStoreRoot(root);
    return printContext({ hippoRoot: storeRoot, tenantId, args, flags, stdinText, personLine });
  });
}
