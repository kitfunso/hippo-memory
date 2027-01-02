import type { Context } from './types.js';
import { strengthOf } from './types.js';
import type { ContextOptions, ContextResult } from './context/context-types.js';
import { assembleContext, DEFAULT_CONTEXT_BUDGET } from './context/context.js';
import { contextCost } from './context/context-render.js';
import type { SharedTaskState } from './context/context-task-state.js';
import {
  flushDeliveryRecorder,
  ledgerLastSent,
  ledgerReachOf,
  startDeliveryRecorder,
  type LedgerReach,
} from './ledger-db.js';
import type { LastSent } from '../base/session/skip-unchanged.js';
import { earlyRead, type EarlyRead } from '../base/util/early-read.js';
import { clock } from '../base/util/write-budget.js';
import type { SerialQueues } from '../base/util/serial-queue.js';
import { sessionPilotArm } from './pilot-arm.js';
import { claudeHookText, type ContextView } from './prompt-hook.js';
import type { DeliveryRecorder } from './delivery/delivery-recorder.js';
import { DeadlineError, untilAborted, wallMs, withDeadline } from '../base/util/deadline.js';
import { errorFields, errorMessage, log } from '../base/util/log.js';
import { requestExpiry } from '../base/errors/http-errors.js';
import { RequestDeadline, type RequestLimits } from '../base/util/request-scope.js';
import { hookContextSession, type ContextSession } from '../base/session/hook-session.js';
import type { ProjectRef } from '../base/scope/project-identity.js';

export const PROMPT_RECALL_MS = 4000;
const RECALL_PAUSE_MS = 300_000;
const RECALL_STORE_GRACE_MS = 250;
// The small-model check ends this long before the recall budget, so a late model sets no recall pause.
const ASK_END_MARGIN_MS = 500;
const HOOK_FRAMING = 'observe';

export interface RecallPause {
  readonly paused: (nowMs: number) => boolean;
  readonly late: (nowMs: number) => void;
}

export function recallPause(): RecallPause {
  let lateAt: number | undefined;
  return {
    paused: (nowMs) => lateAt !== undefined && nowMs - lateAt < RECALL_PAUSE_MS,
    late: (nowMs) => {
      lateAt = nowMs;
    },
  };
}

export interface ClaudeHookRecall {
  readonly on: boolean;
  readonly budgetMs: number;
  readonly pause: RecallPause;
  readonly within: (limits: RequestLimits) => Context;
}

export interface ClaudeHookTurn {
  readonly stdinText: string;
  readonly project: ProjectRef;
  readonly scope: string | null;
  readonly recall: ClaudeHookRecall;
  readonly dedupe: boolean;
  readonly sessionTurns?: SerialQueues<string>;
  readonly request?: RequestLimits;
}

export async function claudeHookTurn(ctx: Context, turn: ClaudeHookTurn): Promise<string> {
  const now = ctx.infra.clock();
  const startedMs = clock();
  const session = hookContextSession(turn.stdinText, undefined);
  let started: EarlyRead<DeliveryRecorder | null> | undefined;
  const recording: EarlyRead<DeliveryRecorder | null> = {
    take: () =>
      (started ??= earlyRead(
        startDeliveryRecorder(ctx, {
          stdinText: turn.stdinText,
          runtime: 'claude-code',
          envSessionId: undefined,
          now,
          startedMs,
        }),
      )).take(),
  };
  return inSessionOrder(ctx, turn, session, () => recordedHookText(ctx, turn, session, recording));
}

async function recordedHookText(
  ctx: Context,
  turn: ClaudeHookTurn,
  session: ContextSession,
  recording: EarlyRead<DeliveryRecorder | null>,
): Promise<string> {
  const text = await hookText(ctx, turn, session, recording);
  await flushDeliveryRecorder(await recording.take());
  return text;
}

async function isHoldout(
  ctx: Context,
  session: ContextSession,
  recording: EarlyRead<DeliveryRecorder | null>,
  reach: LedgerReach,
): Promise<boolean> {
  const write = session.payloadSessionId !== undefined;
  const arm = await sessionPilotArm(ctx.tenantId, session.currentSessionId, write, {
    reach,
    ownTenantOnly: true,
  });
  if (arm !== 'holdout') return false;
  (await recording.take())?.disabled();
  return true;
}

async function hookText(
  ctx: Context,
  turn: ClaudeHookTurn,
  session: ContextSession,
  recording: EarlyRead<DeliveryRecorder | null>,
): Promise<string> {
  const reach = ledgerReachOf(ctx);
  if (await isHoldout(ctx, session, recording, reach)) return '';
  const now = ctx.infra.clock();
  const sharedTaskState: SharedTaskState = { ctx };
  const options = (prompt: string | undefined): ContextOptions => ({
    ...hookOptions(turn, session, now, prompt),
    sharedTaskState,
  });
  const hookLastSent = earlyLastSent(ctx, turn, session);
  const rec = await recording.take();
  const stopRecall = new AbortController();
  const pinsOpts: ContextOptions = { ...options(undefined), deliveryObserver: rec ?? undefined };
  const pinsPromise = assembleContext(ctx, pinsOpts).catch(<E>(err: E): never => {
    stopRecall.abort(err);
    throw err;
  });
  const recallPromise = recallsOn(ctx, turn, session)
    ? recallWithin(turn, options(session.prompt), stopRecall.signal, ctx.signal)
    : undefined;
  const [pins, recall] = await pinsOutcomeFirst(pinsPromise, recallPromise);
  ctx.signal?.throwIfAborted();
  const view: ContextView = {
    config: ctx.config,
    tenantId: ctx.tenantId,
    project: turn.project,
    ledgerSessionId: session.ledgerSessionId,
    payloadSessionId: session.payloadSessionId,
    pinnedOnly: true,
    framing: HOOK_FRAMING,
    rec,
    result: pins,
    reach,
    now,
    strength: strengthOf(ctx),
    skipUnchanged: turn.dedupe ? undefined : false,
    hookLastSent,
  };
  return claudeHookText(view, recall);
}

async function pinsOutcomeFirst<P, R>(
  pins: Promise<P>,
  recall: Promise<R> | undefined,
): Promise<[P, R | undefined]> {
  const [pinsOutcome, recallOutcome] = await Promise.allSettled([pins, recall]);
  if (pinsOutcome.status === 'rejected') throw pinsOutcome.reason;
  if (recallOutcome.status === 'rejected') throw recallOutcome.reason;
  return [pinsOutcome.value, recallOutcome.value];
}

function recallsOn(ctx: Context, turn: ClaudeHookTurn, session: ContextSession): boolean {
  return (
    turn.recall.on &&
    ctx.config.pinnedInject.promptRecall === true &&
    (session.prompt ?? '').trim() !== '' &&
    !turn.recall.pause.paused(wallMs())
  );
}

function inSessionOrder<T>(
  ctx: Context,
  turn: ClaudeHookTurn,
  session: ContextSession,
  job: () => Promise<T>,
): Promise<T> {
  const { sessionTurns } = turn;
  const id = session.payloadSessionId;
  const stillWanted = (): Promise<T> => {
    ctx.signal?.throwIfAborted();
    return job();
  };
  return sessionTurns === undefined || id === undefined
    ? stillWanted()
    : sessionTurns.run(`${ctx.tenantId}\0${id}`, stillWanted);
}

function earlyLastSent(
  ctx: Context,
  turn: ClaudeHookTurn,
  session: ContextSession,
): EarlyRead<LastSent | null | undefined> | undefined {
  const id = session.payloadSessionId;
  const skips = turn.dedupe && ctx.config.pinnedInject.skipUnchanged !== false;
  if (turn.sessionTurns === undefined || id === undefined || !skips) return undefined;
  return earlyRead(ledgerLastSent(ctx.tenantId, id, 'hook', ledgerReachOf(ctx)));
}

async function recallWithin(
  { recall, request = {} }: ClaudeHookTurn,
  recallOpts: ContextOptions,
  stopRecall: AbortSignal,
  requestSignal: AbortSignal | undefined,
): Promise<ContextResult | undefined> {
  const deadline = new RequestDeadline(recall.budgetMs + RECALL_STORE_GRACE_MS);
  const ended =
    requestSignal === undefined ? stopRecall : AbortSignal.any([stopRecall, requestSignal]);
  const askModelBy = wallMs() + recall.budgetMs - ASK_END_MARGIN_MS;
  try {
    return await withDeadline(recall.budgetMs, (budgetSignal) =>
      untilAborted(
        ended,
        assembleContext(
          recall.within({
            deadline,
            signal: AbortSignal.any([budgetSignal, ended]),
            optional: true,
          }),
          { ...recallOpts, askModelBy },
        ),
      ),
    );
  } catch (err) {
    if (stopRecall.aborted) return undefined;
    const expired = requestExpiry(request, err);
    if (expired !== undefined) throw expired;
    if (ended.aborted) return undefined;
    if (!(err instanceof DeadlineError)) {
      log.warn(
        `prompt recall failed, so the turn sends the pins alone: ${errorMessage(err)}`,
        errorFields(err),
      );
      return undefined;
    }
    recall.pause.late(wallMs());
    log.warn(
      `prompt recall missed its deadline of ${recall.budgetMs} ms, so the turn sends the pins ` +
        `alone and recall pauses for ${RECALL_PAUSE_MS / 1000} s`,
      errorFields(err),
    );
    return undefined;
  }
}

function hookOptions(
  turn: ClaudeHookTurn,
  session: ContextSession,
  now: Date,
  prompt: string | undefined,
): ContextOptions {
  return {
    q: '',
    budget: DEFAULT_CONTEXT_BUDGET,
    pinnedOnly: true,
    scope: turn.scope ?? undefined,
    includeRecent: 0,
    crossProject: false,
    currentProject: turn.project,
    currentSessionId: session.currentSessionId,
    prompt,
    continuity: 'pointer',
    ownHandoffOnly: true,
    cost: contextCost('additional-context', HOOK_FRAMING, now),
  };
}
