// Root-keyed goals and predictions forms tests call; production code goes through the port or the handle-first forms.

import { CLI_ACTOR } from '../../../src/base/scope/actor.js';
import { resolveTenantId } from '../../../src/surface/server/boot.js';
import type { CompleteGoalOptions, PushGoalOptions } from '../../../src/base/ports/store/goals.js';
import type { Goal } from '../../../src/base/ports/store/types.js';
import type { Prediction, PredictionClose } from '../../../src/base/ports/store/objects.js';
import { sqliteStore } from '../test-session.js';

export async function pushGoal(hippoRoot: string, opts: PushGoalOptions): Promise<Goal> {
  return await sqliteStore(hippoRoot).goals.push(opts.tenantId, opts);
}

export async function completeGoal(hippoRoot: string, goalId: string, opts: CompleteGoalOptions): Promise<void> {
  return await sqliteStore(hippoRoot).goals.complete(resolveTenantId({}), goalId, opts);
}

export async function resumeGoal(hippoRoot: string, goalId: string): Promise<void> {
  return await sqliteStore(hippoRoot).goals.resume(resolveTenantId({}), goalId);
}

export async function closePrediction(
  hippoRoot: string,
  tenantId: string,
  id: number,
  close: Omit<PredictionClose, 'actor'>,
  actor: string = CLI_ACTOR,
): Promise<Prediction> {
  return await sqliteStore(hippoRoot).objects.closeObject(tenantId, 'prediction', id, { ...close, actor });
}
