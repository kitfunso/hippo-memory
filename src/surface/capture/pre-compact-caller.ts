// PreCompact for a caller on another machine: the record and the owner's snapshot go under its
// tenant and project; only a refused bind, a write gate refusal or the holdout arm withholds the instruction.
import { sharedStoreOf, type ContextWith, type EntryContext } from '../../api/types.js';
import { PRE_COMPACT_INSTRUCTION } from './compaction-record.js';
import { errorMessage, log, errorFields } from '../../base/util/log.js';
import type { CallerProject } from '../../api/prompt-hook.js';
import {
  assertTrigger,
  bindCaller,
  callerInHoldout,
  checkedWorkingState,
} from './caller-session.js';
import { mergeWorkingState, type WorkingState } from '../../base/session/working-state.js';
import type { ContinuityKey } from '../../base/ports/store/types.js';
import { withEntryInfra } from '../entry-infra.js';
import { captureScope } from '../../api/private-reads.js';
import { isRestrictedScope, RECALL_DEFAULT_DENY_SCOPES } from '../../base/scope/recall-scope.js';
import { ForbiddenError } from '../../base/errors/api-errors.js';
import type { TaskSnapshot } from '../../base/ports/store/sessions.js';

export interface CallerPreCompactRequest {
  readonly sessionId: string;
  readonly project: CallerProject;
  readonly trigger: string | null;
  /** What the caller read off its transcript; null when nothing was derivable. */
  readonly workingState: WorkingState | null;
}

export interface CallerHookOutput {
  /** What the hook prints; '' prints nothing. */
  readonly stdout: string;
}

/** A failed step is logged and the instruction still goes out, as the local hook prints it
 * before any store work. */
async function logged<T>(what: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    // The write gate's refusal is the caller's answer, not a step to skip.
    if (err instanceof ForbiddenError) throw err;
    log.warn(`pre-compact: ${what}: ${errorMessage(err)}`, errorFields(err));
    return null;
  }
}

export async function preCompactForCaller(
  given: EntryContext<ContextWith<'compactions' | 'sessions'>>,
  req: CallerPreCompactRequest,
): Promise<CallerHookOutput> {
  const ctx = withEntryInfra(given);
  assertTrigger(req.trigger);
  const state = checkedWorkingState(req.workingState);
  const key = await bindCaller(ctx, req.sessionId, req.project);
  if (await callerInHoldout(ctx, req.sessionId)) return { stdout: '' };
  const start = {
    sessionId: req.sessionId,
    originProject: req.project.name,
    trigger: req.trigger,
    cwd: null,
    transcriptPath: null,
  };
  const { compactions } = ctx.store;
  const recordId = await logged('compaction record not started', () =>
    compactions.start(ctx.tenantId, start),
  );
  if (state !== null && (await saveOwnerSnapshot(ctx, req, key, state)) && recordId !== null) {
    // Marked under ctx.tenantId, which the environment's tenant may not be.
    await logged('compaction record not marked with its snapshot', () =>
      compactions.markSnapshotSaved(ctx.tenantId, recordId),
    );
  }
  return { stdout: PRE_COMPACT_INSTRUCTION };
}

/** `scope`, or the hidden one when the merge can take text of another restricted scope from
 * `existing`. */
function mergedScope(
  scope: string | null,
  existing: TaskSnapshot | null,
  sessionId: string,
): string | null {
  // The merge takes nothing from another session's snapshot.
  if (existing === null || (existing.sessionId ?? sessionId) !== sessionId) return scope;
  const held = existing.scope;
  return isRestrictedScope(held) && held !== scope ? RECALL_DEFAULT_DENY_SCOPES[0] : scope;
}

/** True when the owner's snapshot was saved. */
async function saveOwnerSnapshot(
  ctx: ContextWith<'sessions'>,
  { sessionId, project }: Pick<CallerPreCompactRequest, 'sessionId' | 'project'>,
  key: ContinuityKey,
  state: WorkingState,
): Promise<boolean> {
  const { sessions } = ctx.store;
  const capture = await logged('capture scope not read', () =>
    captureScope(ctx, sessionId, project),
  );
  if (capture === null) return false;
  const existing = await logged('snapshot not loaded', () =>
    sessions.loadSnapshot(ctx.tenantId, {}, key),
  );
  const merged = mergeWorkingState(state, existing, sessionId);
  if (merged === null) return false;
  const scope = sharedStoreOf(ctx)
    ? mergedScope(capture.scope, existing, sessionId)
    : capture.scope;
  const snapshot = { ...merged, source: 'pre-compact', sessionId, scope };
  const saved = await logged('snapshot not saved', () =>
    sessions.save(ctx.tenantId, 'snapshot', snapshot, key),
  );
  return saved !== null;
}
