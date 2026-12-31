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

interface ShownRow {
  readonly scope?: string | null;
  readonly id?: string | number;
}

/** The record's text for a note in the person's own scope: the scope, and the note's id when one is
 * known. The number of a handoff or an event names no memory, so a save that compares keeps every item. */
function ownNoteRecord(own: string, id: ShownRow['id']): string {
  return id === undefined ? own : `${own}\n${id}`;
}

interface SortedReads {
  /** The restricted scopes, the person's own left out. */
  readonly scopes: readonly string[];
  /** The ids of the person's own notes; '' stands for a read that named none. */
  readonly ownNotes: readonly string[];
}

function sortReads(read: readonly string[], actor: ScopeActor): SortedReads {
  const own = personalScopeOf(actor);
  if (own === null) return { scopes: read, ownNotes: [] };
  const isOwn = (text: string): boolean => text === own || text.startsWith(`${own}\n`);
  return {
    scopes: read.filter((text) => !isOwn(text)),
    ownNotes: read.filter(isOwn).map((text) => text.slice(own.length + 1)),
  };
}

/** True for own notes that this window recorded lately: a session start is dated at least that far
 * back, so the record that stays already counts for this session, and no automatic item turns open. */
async function notedLately(
  ctx: SessionsContext,
  own: string | null,
  records: readonly string[],
): Promise<boolean> {
  const isOwn = (r: string): boolean => own !== null && (r === own || r.startsWith(`${own}\n`));
  const now = ctx.infra?.clock();
  if (!now || ctx.window === undefined || !records.every(isOwn)) return false;
  const { SHORTEST_LOOKBACK_MS } = await import('./auth/session-owners.js');
  const since = new Date(now.getTime() - SHORTEST_LOOKBACK_MS).toISOString();
  const known = await ctx.store.sessions?.privateReadsOf?.(
    ctx.tenantId,
    ownerOrSubject(ctx.actor),
    { since, window: ctx.window },
  );
  return records.every((r) => known?.includes(r));
}

/** Records the restricted scopes of what an answer shows, or of a note the person writes, and the
 * ids of the person's own notes among them. Await it before the answer or the write: a throw stops both. */
export async function notePrivateRead(
  ctx: SessionsContext,
  shown: Iterable<ShownRow>,
): Promise<void> {
  if (!sharedStoreOf(ctx) || readOnlyOf(ctx)) return;
  const own = personalScopeOf(ctx.actor);
  const scopes = new Set<string>();
  for (const { scope, id } of shown) {
    if (scope && isRestrictedScope(scope)) {
      scopes.add(scope === own ? ownNoteRecord(own, id) : scope);
    }
  }
  if (scopes.size === 0 || (await notedLately(ctx, own, [...scopes]))) return;
  // On a store with no such method, captureScope saves nothing.
  await ctx.store.sessions?.markPrivateReads?.(
    ctx.tenantId,
    ownerOrSubject(ctx.actor),
    [...scopes],
    shownIn(ctx),
  );
}

/** Stands for the person's wish that the session stays theirs. It names no note, so a save that
 * compares keeps every item of the session. */
const ASKED = 'asked';

/** Records that the person asked for privacy. A key of no person has no scope of its own, so its
 * session saves nothing by itself. */
export async function notePrivateAsk(ctx: SessionsContext): Promise<void> {
  const own = personalScopeOf(ctx.actor);
  const row = own === null ? { scope: UNREADABLE_SCOPE } : { scope: own, id: ASKED };
  await notePrivateRead(ctx, [row]);
}

/** Whether the person asked for privacy in this window at or after `sinceMs`. */
export async function askedPrivate(ctx: SessionsContext, sinceMs: number): Promise<boolean> {
  const own = personalScopeOf(ctx.actor);
  if (own === null || !sharedStoreOf(ctx)) return false;
  const query = { since: new Date(sinceMs).toISOString(), window: ctx.window };
  const owner = ownerOrSubject(ctx.actor);
  const known = await ctx.store.sessions?.privateReadsOf?.(ctx.tenantId, owner, query);
  return known?.includes(ownNoteRecord(own, ASKED)) ?? false;
}

/** Stands for a note that no longer exists. */
const GONE = 'gone';

/** The own notes that the session of a shown handoff or snapshot held: its text can tell them. */
export async function notesBehind(
  ctx: SessionsContext,
  shown: ReadonlyArray<{ readonly sessionId?: string | null } | null | undefined>,
): Promise<readonly ShownRow[]> {
  const own = personalScopeOf(ctx.actor);
  if (!sharedStoreOf(ctx) || own === null) return [];
  const sessions = new Set(shown.flatMap((row) => row?.sessionId || []));
  const rows: ShownRow[] = [];
  for (const sessionId of sessions) {
    const owner = ownerOrSubject(ctx.actor);
    const query = { sessionId, window: ctx.window };
    const read = await ctx.store.sessions?.privateReadsOf?.(ctx.tenantId, owner, query);
    // A note that is gone holds back this one session, and is not passed on to the next.
    const ids = sortReads(read ?? [], ctx.actor).ownNotes.filter((id) => id !== GONE);
    const named = ids.filter((id) => id !== '');
    const alive = await ctx.store.entriesByIds(named, ctx.tenantId);
    rows.push(...alive.map(({ id }) => ({ scope: own, id })));
    if (alive.length < ids.length) rows.push({ scope: own, id: GONE });
  }
  return rows;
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

export type CaptureProject = { readonly name: string; readonly aliases?: readonly string[] };

/** Whether a note from this session may be saved, and in which scope. With `project`, a shared store
 * that can answer also asks the project write gate, and the scope it names counts as one read. */
export async function captureScope(
  ctx: SessionsContext,
  sessionId: string,
  project?: CaptureProject | null,
): Promise<CaptureScope> {
  const { save, scope } = await sessionScope(ctx, sessionId, project);
  return { save, scope };
}

/** `captureScope`, and the ids of the person's own notes that the session holds. */
export async function sessionScope(
  ctx: SessionsContext,
  sessionId: string,
  project?: CaptureProject | null,
): Promise<CaptureScope & Pick<SortedReads, 'ownNotes'>> {
  if (!sharedStoreOf(ctx)) return { save: true, scope: null, ownNotes: [] };
  const { sessions } = ctx.store;
  // A store that cannot record or cannot answer cannot say that the text is open.
  if (!sessions?.markPrivateReads || !sessions.privateReadsOf) return { ...HIDDEN, ownNotes: [] };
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
  const { scopes, ownNotes } = sortReads(read, ctx.actor);
  return { ...scopeForCapture(home === null ? scopes : [...scopes, home], ctx.actor), ownNotes };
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
  const reads = known ? sortReads(known, ctx.actor).scopes : (recallGrantsOf(ctx.actor) ?? []);
  const read = reads.filter((scope) => scope !== home);
  const scopes = read.filter((scope) => !isWithheld(scope) && canReadScope(ctx.actor, scope));
  return { readAny: read.length > 0 || (!known && ctx.actor.role === 'admin'), scopes };
}
