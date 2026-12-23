// The rule that a saved note keeps the restricted scope of what the session read.
import {
  ownerOrSubject,
  readOnlyOf,
  sharedStoreOf,
  type ContextWith,
  type EntryContext,
} from './types.js';
import {
  canReadScope,
  commonDerivationScope,
  isQuarantineScope,
  isRestrictedScope,
  personalScopeOf,
  RECALL_DEFAULT_DENY_SCOPES,
  recallGrantsOf,
  type ScopeActor,
} from '../base/scope/recall-scope.js';
import type { ProjectRef } from '../base/scope/project-identity.js';
import type { Context } from './types.js';

/** A plain Context passes: a store without the sessions group is one that cannot answer. */
type SessionsContext = EntryContext<ContextWith<never, 'sessions'>>;

/** With `save` false, `scope` hides the text from each read; only the session's own snapshot and a
 * handover card use it. */
export interface CaptureScope {
  readonly save: boolean;
  readonly scope: string | null;
}

const [UNREADABLE_SCOPE] = RECALL_DEFAULT_DENY_SCOPES;
const HIDDEN: CaptureScope = { save: false, scope: UNREADABLE_SCOPE };

/** A scope that no saved note may take, whoever asks. */
export function isWithheld(scope: string | null): boolean {
  return isQuarantineScope(scope) || scope === UNREADABLE_SCOPE;
}

/** Where a read was shown. A window names it best; a session id is for a command with no window. */
function shownIn(ctx: Pick<Context, 'window' | 'clientSession'>) {
  if (ctx.window) return { window: ctx.window };
  return ctx.clientSession ? { sessionId: ctx.clientSession } : undefined;
}

/** Records the restricted scopes of what an answer shows, or of a note the person writes. Await it
 * before the answer or the write: a throw stops both. */
export async function notePrivateRead(
  ctx: SessionsContext,
  shown: Iterable<{ readonly scope?: string | null }>,
): Promise<void> {
  if (!sharedStoreOf(ctx) || readOnlyOf(ctx)) return;
  const own = personalScopeOf(ctx.actor);
  const scopes = new Set<string>();
  for (const { scope } of shown) {
    if (scope && isRestrictedScope(scope) && scope !== own) scopes.add(scope);
  }
  if (scopes.size === 0) return;
  // On a store with no such method, captureScope saves nothing.
  await ctx.store.sessions?.markPrivateReads?.(
    ctx.tenantId,
    ownerOrSubject(ctx.actor),
    [...scopes],
    shownIn(ctx),
  );
}

/** The team scope of `project`, marked as read in this window, so the session's talk is saved there. */
export async function noteProjectHome(
  ctx: ContextWith<never, 'sessions'>,
  project: ProjectRef | undefined,
): Promise<string | null> {
  if (ctx.projectWriteGate === undefined) return null;
  // Loaded here, so a command that only records a read does not load the write gate.
  const { projectHome } = await import('./project-write-gate.js');
  const { SHORTEST_LOOKBACK_MS } = await import('./auth/session-owners.js');
  const home = await projectHome(ctx, project);
  if (home === null || !sharedStoreOf(ctx) || readOnlyOf(ctx)) return home;
  if (ctx.window !== undefined) {
    // A session start is dated at least this far back, so a mark this fresh counts for any session.
    const since = new Date(ctx.infra.clock().getTime() - SHORTEST_LOOKBACK_MS).toISOString();
    const known = await ctx.store.sessions?.privateReadsOf?.(
      ctx.tenantId,
      ownerOrSubject(ctx.actor),
      { since, window: ctx.window },
    );
    // Skips the write lock on most prompts; a request with no window always writes.
    if (known?.includes(home)) return home;
  }
  await notePrivateRead(ctx, [{ scope: home }]);
  return home;
}

/** `read`: the restricted scopes in the session's window, the actor's own personal scope left out. */
export function scopeForCapture(read: readonly string[], actor: ScopeActor): CaptureScope {
  // The rule that sleep uses for its derived rows: two scopes have no shared home.
  const common = commonDerivationScope(read);
  if (!common.ok || isWithheld(common.scope) || !canReadScope(actor, common.scope)) return HIDDEN;
  return { save: true, scope: common.scope };
}

/** Whether a note from this session may be saved, and in which scope. With `project`, a shared store
 * that can answer also asks the project write gate, and the scope it names counts as one read. */
export async function captureScope(
  ctx: SessionsContext,
  sessionId: string,
  project?: { readonly name: string; readonly aliases?: readonly string[] } | null,
): Promise<CaptureScope> {
  if (!sharedStoreOf(ctx)) return { save: true, scope: null };
  const { sessions } = ctx.store;
  // A store that cannot record or cannot answer cannot say that the text is open.
  if (!sessions?.markPrivateReads || !sessions.privateReadsOf) return HIDDEN;
  const owner = ownerOrSubject(ctx.actor);
  const read = await sessions.privateReadsOf(ctx.tenantId, owner, {
    sessionId,
    window: ctx.window,
  });
  let home: string | null = null;
  if (project !== undefined) {
    // Loaded here, so a command that only records a read does not load the write gate.
    const { admitProjectWrite } = await import('./project-write-gate.js');
    home = await admitProjectWrite(ctx, project);
  }
  return scopeForCapture(home === null ? read : [...read, home], ctx.actor);
}

export interface RecentPrivateReads {
  /** True when anything restricted was read, also when the caller can no longer read it. On a store
   * with no such record, true for whoever can read a restricted note. */
  readonly readAny: boolean;
  /** The scopes a note may still be saved in. */
  readonly scopes: readonly string[];
}

/** What the caller read at or after `sinceMs`, an instant in epoch milliseconds, so a write can
 * ask who sees it. A read of `home`, where an open note lands, raises no question. */
export async function recentPrivateReads(
  ctx: SessionsContext,
  sinceMs: number,
  home: string | null = null,
): Promise<RecentPrivateReads> {
  if (!sharedStoreOf(ctx)) return { readAny: false, scopes: [] };
  const owner = ownerOrSubject(ctx.actor);
  const since = new Date(sinceMs).toISOString();
  const query = { since, window: ctx.window };
  const known = await ctx.store.sessions?.privateReadsOf?.(ctx.tenantId, owner, query);
  const read = (known ?? recallGrantsOf(ctx.actor) ?? []).filter((scope) => scope !== home);
  const scopes = read.filter((scope) => !isWithheld(scope) && canReadScope(ctx.actor, scope));
  return { readAny: read.length > 0 || (!known && ctx.actor.role === 'admin'), scopes };
}
