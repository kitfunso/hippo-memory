// A session id belongs to the first owner that binds it, so one developer's client cannot write
// into another's session.
import { ConflictError } from '../../base/errors/api-errors.js';
import { ownerOrSubject, type EntryContext, type ContextWith } from '../types.js';
import { assertTenantId } from '../../base/scope/tenant-id.js';
import { DAY_MS, MINUTE_MS } from '../../base/util/time.js';

/** Bindings older than this are pruned when a new session binds. */
const BINDING_RETENTION_DAYS = 90;

// A queued post can wait 7 days, so a post that arrives first says nothing about the start.
const LONGEST_LOOKBACK_MS = 7 * DAY_MS;
export const SHORTEST_LOOKBACK_MS = 10 * MINUTE_MS;

/** Binds `sessionId` to the caller's owner on first use, through the store's sessions group; a
 * session another owner holds is a 409, so the client can set it aside. A failure rejects, never
 * throws. `startedMsAgo` is the session's age as its client gives it; a first bind stamps the start
 * that long ago, within 10 minutes and 7 days, and 7 days when it is absent. Each bind, a later one
 * too, records `ctx.window`: it must be the window the session ran in, not that of a process that
 * sends queued work for it. */
export async function bindSessionOwner(
  ctx: EntryContext<ContextWith<'sessions'>>,
  sessionId: string,
  opts: { readonly startedMsAgo?: number } = {},
): Promise<void> {
  assertTenantId('bindSessionOwner', ctx.tenantId);
  const owner = ownerOrSubject(ctx.actor);
  const retentionMs = BINDING_RETENTION_DAYS * DAY_MS;
  const age = opts.startedMsAgo ?? LONGEST_LOOKBACK_MS;
  const lookbackMs = Math.min(Math.max(age, SHORTEST_LOOKBACK_MS), LONGEST_LOOKBACK_MS);
  const bound = await ctx.store.sessions.bindSessionOwner(
    ctx.tenantId,
    sessionId,
    owner,
    retentionMs,
    lookbackMs,
    ctx.window,
  );
  if (bound !== owner) throw new ConflictError('session id belongs to another caller');
}
