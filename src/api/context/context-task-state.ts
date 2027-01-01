// The snapshot, handoff and events a context call shows.
import {
  COMPACT_RESUME_MAX_AGE_MS,
  freshActiveSnapshot,
  SNAPSHOT_AMBIENT_MAX_AGE_MS,
} from '../../base/session/session-snapshot.js';
import type { SessionEvent, TaskSnapshot } from '../../base/ports/store/sessions.js';
import { isOwnTranscriptHandoff, type SessionHandoff } from '../../base/session/handoff.js';
import { tokenPurse } from '../../base/util/token-text.js';
import { projectNames } from '../../base/scope/project-identity.js';
import { passesScopeFilterForRecall } from '../../base/scope/recall-scope.js';
import { planContext, sourceOf, type ContextPlan } from './context-plan.js';
import type { ContextOptions, ContextResult, ContinuityMode } from './context-types.js';
import { type Context, ownerOrSubject } from '../types.js';
import { noteProjectHome } from '../private-reads.js';
import type { ContinuityKey } from '../../base/ports/store/types.js';
import type { HandoffFilter, Sessions } from '../../base/ports/store/sessions.js';
import { CONTINUITY_EVENT_LIMIT } from '../continuity/continuity.js';
import { isPointerSafeId } from '../../base/util/session-id.js';

/** The task-state sections printed ahead of the memories, and the budget left once they are
 * paid. */
export interface TaskSections {
  activeSnapshot: TaskSnapshot | null;
  shownSnapshot: TaskSnapshot | null;
  snapshotMode: ContinuityMode;
  shownHandoff: SessionHandoff | null;
  /** An eligible handoff the caller asked to leave out, kept so its transcript-digest row stays
   * hidden. */
  omittedHandoff: SessionHandoff | null;
  /** Another chat's handoff that the CLI hook may point to once. */
  otherHandoff: SessionHandoff | null;
  handoffMode: ContinuityMode;
  shownEvents: SessionEvent[];
  left: number;
}

interface RawTaskState {
  readonly snapshot: TaskSnapshot | null;
  readonly handoff: SessionHandoff | null;
  readonly events: readonly SessionEvent[];
}

const NO_TASK_STATE: RawTaskState = { snapshot: null, handoff: null, events: [] };

export interface SharedTaskState {
  readonly ctx?: Context;
  read?: Promise<RawTaskState>;
}

function loadRawTaskState(
  ctx: Context,
  opts: ContextOptions,
  plan: ContextPlan,
): Promise<RawTaskState> {
  const shared = opts.sharedTaskState;
  if (shared === undefined) return readRawTaskState(ctx, opts, plan);
  shared.read ??= readSharedTaskState(shared.ctx ?? ctx, ctx, opts, plan);
  return shared.read;
}

async function readSharedTaskState(
  reader: Context,
  ctx: Context,
  opts: ContextOptions,
  plan: ContextPlan,
): Promise<RawTaskState> {
  if (reader === ctx) return readRawTaskState(reader, opts, plan);
  const home = opts.exactScope ? null : await noteProjectHome(reader, opts.currentProject);
  return readRawTaskState(reader, opts, planContext(reader, opts, sourceOf(reader.store), home));
}

// Keyed on the RAW snapshot: a scope-hidden active session must not fall through to another
// session's ambient handoff.
async function readRawTaskState(
  ctx: Context,
  opts: ContextOptions,
  plan: ContextPlan,
): Promise<RawTaskState> {
  if (!plan.hasLocalTaskState) return NO_TASK_STATE;
  const { store } = plan.local;
  // On a shared store task state is one person's, keyed by owner and project so it follows them
  // into their next session.
  const key: ContinuityKey | null = plan.sharedStore
    ? { owner: ownerOrSubject(ctx.actor), project: projectNames(plan.currentProject) }
    : null;
  const block = await store.continuity(ctx.tenantId, CONTINUITY_EVENT_LIMIT, key);
  // Bounded read: an orphaned snapshot ages out of this ambient surface; the owner session's read
  // stays unbounded.
  const snapshot = freshActiveSnapshot(block.activeSnapshot, {
    sessionId: opts.currentSessionId,
    nowMs: ctx.infra.clock().getTime(),
  });
  const isPast = opts.pinnedOnly && snapshot && isPastItsCompaction(snapshot, opts, ctx);
  // An unfinished handoff's scope is admitted in the read, so a newer denied row can't hide an
  // older eligible one.
  const unfinished = {
    sessionId: isPast ? snapshot.sessionId : null,
    unfinishedOnly: true,
    maxAgeMs: SNAPSHOT_AMBIENT_MAX_AGE_MS,
    scopeFilter: 'default-deny',
    ownScope: plan.ownScope,
    grants: plan.grants,
  } as const;
  const { sessions } = store;
  const read = { ctx, opts, filter: unfinished, key };
  // The block's handoff and events are the raw snapshot's session's, so they stand only while that
  // snapshot is fresh.
  if (snapshot?.sessionId && !isPast) {
    const handoff = await handoffBeside(sessions, read, { plan, snapshot, block });
    return { snapshot, handoff, events: block.recentSessionEvents };
  }
  // A store that keeps no session rows has no handoff to offer.
  const handoff = sessions && (await sessions.read(ctx.tenantId, 'handoff', unfinished, key));
  if (!isPast) {
    const shown = sessions && handoff ? await pastOwnHandoff(sessions, read, handoff) : null;
    return { snapshot, handoff: shown, events: [] };
  }
  // One taken from the transcript is as old as the task; one written by hand stays.
  const isHandmade = handoff && handoff.evidence?.derivedFrom !== 'transcript';
  return { ...NO_TASK_STATE, handoff: isHandmade ? handoff : null };
}

interface HandoffRead {
  readonly ctx: Context;
  readonly opts: ContextOptions;
  readonly filter: HandoffFilter;
  readonly key: ContinuityKey | null;
}

interface Beside {
  readonly plan: ContextPlan;
  readonly snapshot: TaskSnapshot;
  readonly block: { readonly sessionHandoff: SessionHandoff | null };
}

/** Another chat can have worked after the snapshot's, so a pointer names the newest handoff. */
async function handoffBeside(
  sessions: Sessions | undefined,
  { ctx, opts, filter, key }: HandoffRead,
  { plan, snapshot, block }: Beside,
): Promise<SessionHandoff | null> {
  const { exactScope, ownScope, grants } = plan;
  // Only where a pointer prints, and never past a snapshot this reader may not see.
  const past =
    continuityModeFor(opts, plan, snapshot.sessionId, 'full') === 'pointer' &&
    passesScopeFilterForRecall(snapshot.scope ?? null, exactScope, ownScope, grants);
  if (!sessions || !past) return block.sessionHandoff;
  const others = {
    ...filter,
    sessionId: null,
    excludeSessionId: opts.currentSessionId || undefined,
  };
  return (await sessions.read(ctx.tenantId, 'handoff', others, key)) ?? block.sessionHandoff;
}

/** A text read looks past this chat's own transcript handoff to the newest one of another chat. */
async function pastOwnHandoff(
  sessions: Sessions,
  { ctx, opts, filter, key }: HandoffRead,
  newest: SessionHandoff,
): Promise<SessionHandoff> {
  if (opts.continuity !== 'pointer') return newest;
  if (!isOwnTranscriptHandoff(newest, opts.currentSessionId)) return newest;
  const rest = { ...filter, sessionId: null, excludeSessionId: newest.sessionId };
  return (await sessions.read(ctx.tenantId, 'handoff', rest, key)) ?? newest;
}

/** A compaction's own snapshot helps right after it; later prompts of that session have moved on,
 * and one saved by hand stays. */
function isPastItsCompaction(
  snapshot: TaskSnapshot,
  { currentSessionId }: ContextOptions,
  ctx: Context,
): boolean {
  return (
    snapshot.source === 'pre-compact' &&
    snapshot.sessionId === currentSessionId &&
    ctx.infra.clock().getTime() - Date.parse(snapshot.updatedAt) > COMPACT_RESUME_MAX_AGE_MS
  );
}

// Sections print ahead of the memories, so they are paid first; one that does not fit is dropped,
// as an oversize entry is.
export async function loadTaskSections(
  ctx: Context,
  opts: ContextOptions,
  plan: ContextPlan,
  startLeft: number,
): Promise<TaskSections> {
  const { exactScope, ownScope, grants, cost } = plan;
  const { pays, left } = tokenPurse(startLeft);
  // The same envelope rule ambientAdmitEntry applies to memory rows.
  const admits = (r: { scope?: string | null }): boolean =>
    passesScopeFilterForRecall(r.scope ?? null, exactScope, ownScope, grants);
  const raw = await loadRawTaskState(ctx, opts, plan);
  const activeSnapshot = raw.snapshot && admits(raw.snapshot) ? raw.snapshot : null;
  const eligibleHandoff = raw.handoff && admits(raw.handoff) ? raw.handoff : null;
  const { sessionHandoff, omittedHandoff } = splitHandoff(opts, eligibleHandoff);
  const snapshotMode = continuityModeFor(opts, plan, activeSnapshot?.sessionId, 'pointer');
  const handoffMode = continuityModeFor(opts, plan, sessionHandoff?.sessionId, 'full');
  const shownSnapshot =
    activeSnapshot && (!cost || pays(cost.snapshot(activeSnapshot, snapshotMode)))
      ? activeSnapshot
      : null;
  const shownHandoff =
    sessionHandoff && (!cost || pays(cost.handoff(sessionHandoff, handoffMode)))
      ? sessionHandoff
      : null;
  // The pointer's command prints the snapshot session's events, so they drop only when that pointer is shown.
  const recentSessionEvents =
    shownSnapshot !== null && snapshotMode === 'pointer' ? [] : raw.events.filter(admits);
  const shownEvents =
    recentSessionEvents.length > 0 && (!cost || pays(cost.trail(recentSessionEvents)))
      ? recentSessionEvents
      : [];
  plan.obs?.sections(
    Number(shownSnapshot !== null) + Number(shownHandoff !== null) + Number(shownEvents.length > 0),
    Number(activeSnapshot !== shownSnapshot) +
      Number(sessionHandoff !== shownHandoff) +
      Number(recentSessionEvents.length !== shownEvents.length),
  );
  return {
    activeSnapshot,
    shownSnapshot,
    snapshotMode,
    shownHandoff,
    omittedHandoff,
    otherHandoff: handoffForLine(ctx, opts, plan, omittedHandoff),
    handoffMode,
    shownEvents,
    left: left(),
  };
}

interface SplitHandoff {
  readonly sessionHandoff: SessionHandoff | null;
  readonly omittedHandoff: SessionHandoff | null;
}

// A left-out handoff is another chat's (the hook) or this chat's own transcript read (a text read);
// it is neither shown nor dropped for budget, so the section counts skip it.
function splitHandoff(opts: ContextOptions, eligible: SessionHandoff | null): SplitHandoff {
  if (!eligible) return { sessionHandoff: null, omittedHandoff: null };
  const own = Boolean(opts.currentSessionId) && eligible.sessionId === opts.currentSessionId;
  const repeated =
    opts.continuity === 'pointer' && isOwnTranscriptHandoff(eligible, opts.currentSessionId);
  return repeated || (opts.ownHandoffOnly && !own)
    ? { sessionHandoff: null, omittedHandoff: eligible }
    : { sessionHandoff: eligible, omittedHandoff: null };
}

/** The left-out handoff the hook may point to: another chat's, unfinished, recent, and one that a
 * pointer fits. */
function handoffForLine(
  ctx: Context,
  opts: ContextOptions,
  plan: ContextPlan,
  omitted: SessionHandoff | null,
): SessionHandoff | null {
  // With no id of this chat there is nothing to keep "once" by.
  if (!opts.otherHandoffLine || !opts.currentSessionId || !omitted) return null;
  if (!plan.config.pinnedInject.enabled) return null;
  if (continuityModeFor(opts, plan, omitted.sessionId, 'full') !== 'pointer') return null;
  // Checked on the row: with a fresh snapshot the handoff comes from a read with no such filter.
  const age = ctx.infra.clock().getTime() - Date.parse(omitted.updatedAt);
  return omitted.outcome !== 'success' && age <= SNAPSHOT_AMBIENT_MAX_AGE_MS ? omitted : null;
}

// The command must return this reader's row, so own, shared-store, unsafe-id print whole; no id: `hippo snapshot show`.
function continuityModeFor(
  opts: ContextOptions,
  plan: ContextPlan,
  sessionId: string | null | undefined,
  noIdMode: ContinuityMode,
): ContinuityMode {
  if (opts.continuity !== 'pointer' || plan.sharedStore) return 'full';
  if (!sessionId) return noIdMode;
  return sessionId === opts.currentSessionId || !isPointerSafeId(sessionId) ? 'full' : 'pointer';
}

/** The mode is left out of a full print, so every reader's result reads as before. */
export function pointerModes(s: TaskSections): Pick<ContextResult, 'snapshotMode' | 'handoffMode'> {
  const modes: Pick<ContextResult, 'snapshotMode' | 'handoffMode'> = {};
  if (s.shownSnapshot && s.snapshotMode === 'pointer') modes.snapshotMode = 'pointer';
  if (s.shownHandoff && s.handoffMode === 'pointer') modes.handoffMode = 'pointer';
  return modes;
}
