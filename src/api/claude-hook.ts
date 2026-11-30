import type { Context } from './types.js';
import { strengthOf } from './types.js';
import type { ContextOptions, ContextResult } from './context/context-types.js';
import {
  assembleContext,
  assembleHookContext,
  DEFAULT_CONTEXT_BUDGET,
  type HookSelections,
} from './context/context.js';
import { contextCost } from './context/context-render.js';
import { flushDeliveryRecorder, ledgerReachOf, startDeliveryRecorder } from './ledger-db.js';
import { sessionPilotArm } from './pilot-arm.js';
import { claudeHookText, type ContextView } from './prompt-hook.js';
import type { DeliveryRecorder } from './delivery/delivery-recorder.js';
import { DeadlineError, withDeadline } from '../base/util/deadline.js';
import { hookContextSession, type ContextSession } from '../base/session/hook-session.js';
import type { ProjectRef } from '../base/scope/project-identity.js';

export const PROMPT_RECALL_MS = 4000;
const RECALL_PAUSE_MS = 300_000;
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
}

export interface ClaudeHookTurn {
  readonly stdinText: string;
  readonly project: ProjectRef;
  readonly scope: string | null;
  readonly recall: ClaudeHookRecall;
  readonly dedupe: boolean;
}

export async function claudeHookTurn(ctx: Context, turn: ClaudeHookTurn): Promise<string> {
  const session = hookContextSession(turn.stdinText, undefined);
  const rec = await startDeliveryRecorder(ctx, {
    stdinText: turn.stdinText,
    runtime: 'claude-code',
    envSessionId: undefined,
  });
  const text = await hookText(ctx, turn, session, rec);
  await flushDeliveryRecorder(rec);
  return text;
}

async function hookText(
  ctx: Context,
  turn: ClaudeHookTurn,
  session: ContextSession,
  rec: DeliveryRecorder | null,
): Promise<string> {
  const reach = ledgerReachOf(ctx);
  const write = session.payloadSessionId !== undefined;
  const arm = await sessionPilotArm(ctx.tenantId, session.currentSessionId, write, { reach });
  if (arm === 'holdout') {
    rec?.disabled();
    return '';
  }
  const now = ctx.infra.clock();
  const options = (prompt: string | undefined): ContextOptions =>
    hookOptions(turn, session, now, prompt);
  const pinsOpts: ContextOptions = { ...options(undefined), deliveryObserver: rec ?? undefined };
  const recallOn =
    turn.recall.on &&
    ctx.config.pinnedInject.promptRecall === true &&
    (session.prompt ?? '').trim() !== '' &&
    !turn.recall.pause.paused(Date.now());
  const picked = recallOn
    ? await withRecall(ctx, turn.recall, pinsOpts, options(session.prompt))
    : { pins: await assembleContext(ctx, pinsOpts), recall: undefined };
  const view: ContextView = {
    config: ctx.config,
    tenantId: ctx.tenantId,
    project: turn.project,
    ledgerSessionId: session.ledgerSessionId,
    payloadSessionId: session.payloadSessionId,
    pinnedOnly: true,
    framing: HOOK_FRAMING,
    rec,
    result: picked.pins,
    reach,
    now,
    strength: strengthOf(ctx),
    skipUnchanged: turn.dedupe ? undefined : false,
  };
  return claudeHookText(view, picked.recall);
}

async function withRecall(
  ctx: Context,
  recall: ClaudeHookRecall,
  pinsOpts: ContextOptions,
  recallOpts: ContextOptions,
): Promise<HookSelections | { pins: ContextResult; recall: undefined }> {
  try {
    return await withDeadline(recall.budgetMs, () =>
      assembleHookContext(ctx, pinsOpts, recallOpts),
    );
  } catch (err) {
    if (!(err instanceof DeadlineError)) throw err;
    recall.pause.late(Date.now());
    return { pins: await assembleContext(ctx, pinsOpts), recall: undefined };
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
