// Where-you-left-off: the active task snapshot with the session events that follow it.

import type { SessionEvent, TaskSnapshot } from '../../base/ports/store/sessions.js';
import type { ContextWith } from '../types.js';

/** Session events the continuity block carries beside the snapshot and handoff, the newest kept. */
export const CONTINUITY_EVENT_LIMIT = 5;

export interface LatestContinuity {
  snapshot: TaskSnapshot | null;
  events: SessionEvent[];
}

/** The snapshot and recent events of `sessionId`; with none given, the active snapshot and the
 * events of its session. */
export async function continuityLatest(
  ctx: ContextWith<'sessions'>,
  opts: { sessionId?: string; limit: number },
): Promise<LatestContinuity> {
  const { sessions } = ctx.store;
  const snapshot = await sessions.loadSnapshot(ctx.tenantId, { sessionId: opts.sessionId }, null);
  const events = await sessions.read(ctx.tenantId, 'event', {
    sessionId: opts.sessionId || snapshot?.sessionId || undefined,
    limit: opts.limit,
  });
  return { snapshot, events };
}
