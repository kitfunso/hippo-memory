// The per-session goal stack that recall boosts: push, list, complete, suspend and resume.

import type { CompleteGoalOptions, PushGoalOptions } from '../../base/ports/store/goals.js';
import { requireHostAdmin, type ContextWith, type EntryContext } from '../types.js';
import type { Goal } from '../../base/ports/store/types.js';

/** What a new goal carries; its tenant is always the caller's. */
export type GoalPushOptions = Omit<PushGoalOptions, 'tenantId'>;

/** Push a goal onto `sessionId`'s stack in the caller's tenant. */
export function goalPush(
  ctx: EntryContext<ContextWith<'goals'>>,
  opts: GoalPushOptions,
): Promise<Goal> {
  return ctx.store.goals.push(ctx.tenantId, opts);
}

/** The caller's goals for `sessionId`: active ones, or every status when `all` is set. */
export async function goalList(
  ctx: ContextWith<'goals'>,
  opts: { sessionId: string; all: boolean },
): Promise<Goal[]> {
  if (opts.all) return ctx.store.goals.sessionGoals(ctx.tenantId, opts.sessionId);
  return (await ctx.store.activeGoals({ sessionId: opts.sessionId, tenantId: ctx.tenantId })).goals;
}

/** Complete a goal by id; false, and nothing changed, for an unknown, another tenant's or an already
 * completed goal. Host admin only. */
export async function goalComplete(
  ctx: ContextWith<'goals'>,
  goalId: string,
  opts: CompleteGoalOptions,
): Promise<boolean> {
  requireHostAdmin(ctx, 'Completing a goal by id');
  return ctx.store.goals.complete(ctx.tenantId, goalId, opts);
}

/** Suspend an active goal by id; false when none has it. Host admin only. */
export async function goalSuspend(ctx: ContextWith<'goals'>, goalId: string): Promise<boolean> {
  requireHostAdmin(ctx, 'Suspending a goal by id');
  return ctx.store.goals.suspend(ctx.tenantId, goalId);
}

/** Resume a suspended goal by id, suspending the oldest active one past the depth cap; false when
 * none has it. Host admin only. */
export async function goalResume(ctx: ContextWith<'goals'>, goalId: string): Promise<boolean> {
  requireHostAdmin(ctx, 'Resuming a goal by id');
  return ctx.store.goals.resume(ctx.tenantId, goalId);
}
