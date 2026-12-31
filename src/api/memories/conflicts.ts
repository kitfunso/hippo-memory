// Conflict listing and resolution for every front end, so the reach, status, pair and liveness
// rules live here.
import { forgetSummariesAbove, removingUnderSummaries } from '../../domain/trust/reject-flow.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { BadRequestError, ConflictError, NotFoundError } from '../../base/errors/api-errors.js';
import {
  assertWriteRight,
  canReadScope,
  passesScopeFilterForRecall,
  personalScopeOf,
  scopeReaderOf,
} from '../../base/scope/recall-scope.js';
import type { SortedPair } from '../../base/ports/store/consolidation.js';
import type { RemovedRows } from '../../base/ports/store/entry-writes.js';
import type { MemoryConflict } from '../../base/ports/store/conflicts.js';
import type {
  ConflictMember,
  ConflictRow,
  ConflictSide,
  ConflictStatus,
} from '../../base/ports/store/conflicts.js';
import { conflictLoserFate } from '../../domain/consolidate/conflicts.js';
import { classifyOriginProject } from '../../base/scope/project-identity.js';
import type { CallerProject } from '../prompt-hook.js';
import { isLiveMemory } from '../../base/scope/live-memory.js';
import { MAX_LIST_LIMIT } from '../../base/util/limits.js';
import { keysetPages, pageLimit } from '../pages.js';
import type { KeysetPosition } from '../../base/util/keyset.js';
import { ALL_TENANTS } from '../../base/util/tenant.js';
import { requireHostAdmin, type Actor, type ContextWith } from '../types.js';
import { admitProjectWrite, admitRowWrite } from '../project-write-gate.js';
import type { TenantReach } from './memories.js';
import { reportRemoval, type RemovalReport } from './removal.js';

/** A page of a conflict list: `limit` (default DEFAULT_LIST_LIMIT, at most MAX_LIST_LIMIT) and
 * the position the previous page ended on. */
export interface ConflictPageOptions {
  limit?: number;
  after?: KeysetPosition;
}

export interface ConflictPage {
  conflicts: MemoryConflict[];
  /** Where the next page starts, or null after the last; a filtered page can be short and still
   * go on. */
  next: KeysetPosition | null;
}

export interface ResolveMemoryConflictOptions {
  /** One of the conflict's two memories; the other is the loser. */
  keepId: string;
  /** Delete the loser instead of weakening its half-life. */
  forget?: boolean;
  /** Tombstone the loser's value as well, which removes it whatever `forget` says. */
  rejectLoser?: boolean;
  /** Kept on the tombstone; a conflict-context reason when unset. */
  reason?: string;
}

export interface ResolveMemoryConflictResult extends RemovalReport {
  conflictId: number;
  keptId: string;
  loserId: string;
}

/** A row the caller could not read hides its whole pair. */
function touchable(actor: Actor, row: ConflictRow): boolean {
  return [row.a, row.b].every((member) => member !== null && canReadScope(actor, member.scope));
}

async function touchableConflict(
  ctx: ContextWith<'conflicts'>,
  conflictId: number,
): Promise<ConflictRow | null> {
  const row = await ctx.store.conflicts.get(ctx.tenantId, conflictId);
  return row !== null && touchable(ctx.actor, row) ? row : null;
}

/** Conflict `conflictId` in the caller's tenant, any status; null when missing or a row of it is
 * out of reach. */
export async function conflictGet(
  ctx: ContextWith<'conflicts'>,
  conflictId: number,
): Promise<MemoryConflict | null> {
  return (await touchableConflict(ctx, conflictId))?.conflict ?? null;
}

/** Keeps `keepId` and weakens, deletes or rejects the other side, auditing as `ctx.actor`.
 * NotFound: missing, untouchable or no longer live. Forbidden: a loser to remove the caller may
 * not change. Conflict: already resolved. BadRequest: `keepId` outside the pair. */
export async function conflictResolve(
  ctx: ContextWith<'conflicts'>,
  conflictId: number,
  opts: ResolveMemoryConflictOptions,
): Promise<ResolveMemoryConflictResult> {
  // Any status, so a resolved conflict answers 409 while one holding another person's personal row
  // stays a 404.
  const row = await touchableConflict(ctx, conflictId);
  if (!row) throw new NotFoundError(`conflict not found: ${conflictId}`);
  if (row.conflict.status !== 'open') {
    throw new ConflictError(`conflict ${conflictId} is already resolved`);
  }
  const { keep, loser } = sidesOf(row, opts.keepId);
  const { a, b } = row;
  if (!(a !== null && isLiveMemory(a) && b !== null && isLiveMemory(b))) {
    throw new NotFoundError(
      `conflict ${conflictId} names a memory that is superseded, archived or quarantined`,
    );
  }
  await admitRowWrite(ctx, loser.id, `conflict not found: ${conflictId}`);
  const reason = opts.reason ?? `resolveConflict ${conflictId}: kept ${keep.id}`;
  const fate = conflictLoserFate(opts, loser, personalScopeOf(ctx.actor));
  if (fate.kind === 'reject') await admitProjectWrite(ctx, null);
  const removed =
    fate.kind === 'weaken' ? undefined : await assertMayRemove(ctx, conflictId, loser.id);
  const resolved = await resolveDroppingSummaries(
    ctx,
    {
      conflictId,
      keep,
      loser,
      fate,
      actor: ctx.actor.subject,
      reason,
      at: ctx.infra.clock().toISOString(),
    },
    removed,
  );
  // Every check passed above, so false here is another resolver, or a scope change, getting there
  // first.
  if (!resolved) throw new ConflictError(`conflict ${conflictId} is already resolved`);
  const promoted = fate.kind === 'reject' ? 'remove' : 'keep';
  const marked = resolved.marked && removed;
  const report = await reportRemoval(ctx, resolved.whole, resolved.alongside, { promoted, marked });
  return { conflictId, keptId: keep.id, loserId: loser.id, ...report };
}

/** The store's resolve, then the summaries over a loser it forgot or rejected. Answers the rows that
 * went, or null when nothing was resolved. */
async function resolveDroppingSummaries(
  ctx: ContextWith<'conflicts'>,
  resolution: Parameters<ContextWith<'conflicts'>['store']['conflicts']['resolve']>[1],
  removed: MemoryEntry | undefined,
): Promise<RemovedRows | null> {
  const by = {
    tenantId: ctx.tenantId,
    actor: ctx.actor.subject,
    ownScope: personalScopeOf(ctx.actor),
  };
  const { conflicts } = ctx.store;
  const resolve = async () => {
    if (conflicts.resolveNaming) return conflicts.resolveNaming(ctx.tenantId, resolution);
    const done = await conflicts.resolve(ctx.tenantId, resolution);
    return done ? { whole: removed ? [removed] : [], alongside: [] } : null;
  };
  if (removed === undefined) return resolve();
  // The loser's facts go too, and a reject's copies, whose ids only the store knows.
  const resolved = await removingUnderSummaries(ctx.store, by, resolve);
  if (resolved) await forgetSummariesAbove(ctx.store, by, [removed.dagParentId]);
  return resolved;
}

/** Removing the loser is a forget, so it takes forget's write rights; a loser out of reach is a
 * missing conflict. Answers the loser as it stood. */
async function assertMayRemove(
  ctx: ContextWith<'conflicts'>,
  conflictId: number,
  loserId: string,
): Promise<MemoryEntry> {
  const [loser] = await ctx.store.entriesByIds([loserId], ctx.tenantId);
  assertWriteRight(scopeReaderOf(ctx.actor), loser, loserId, `conflict not found: ${conflictId}`);
  return loser!;
}

interface ResolveSides {
  readonly keep: ConflictSide;
  readonly loser: ConflictSide;
}

/** `keepId`'s side and the other one, with the scopes the store must still find at write time. */
function sidesOf(row: ConflictRow, keepId: string): ResolveSides {
  const { conflict } = row;
  const a = { id: conflict.memoryAId, scope: row.a?.scope ?? null };
  const b = { id: conflict.memoryBId, scope: row.b?.scope ?? null };
  if (keepId === a.id) return { keep: a, loser: b };
  if (keepId === b.id) return { keep: b, loser: a };
  throw new BadRequestError(
    `keep must be one of the two memories in conflict ${conflict.id}: ${a.id}, ${b.id}`,
  );
}

/** One page of open conflicts whose two rows the caller may touch; with `project`, only pairs it could also recall: its
 *  repo or user-global, and no scope it was not asked for. */
export async function conflictListOpen(
  ctx: ContextWith<'conflicts'>,
  opts: ConflictPageOptions & { project?: CallerProject } = {},
): Promise<ConflictPage> {
  const { project } = opts;
  const page = await ctx.store.conflicts.list({
    tenantId: ctx.tenantId,
    status: 'open',
    limit: pageLimit(opts.limit),
    after: opts.after,
  });
  const own = personalScopeOf(ctx.actor);
  const recallable = (member: ConflictMember | null): boolean =>
    !project ||
    (member !== null &&
      classifyOriginProject(member.originProject, project) !== 'cross-project' &&
      passesScopeFilterForRecall(member.scope, undefined, own));
  const shown = (row: ConflictRow): boolean =>
    touchable(ctx.actor, row) && recallable(row.a) && recallable(row.b);
  return { conflicts: page.rows.filter(shown).map((row) => row.conflict), next: page.next };
}

/** One page of conflicts with `status` ('*' for any) in reach, with no scope filter: the host's
 * own view, so the host admin only. */
export async function conflictList(
  ctx: ContextWith<'conflicts'>,
  status: ConflictStatus | '*',
  reach: TenantReach = {},
  opts: ConflictPageOptions = {},
): Promise<ConflictPage> {
  requireHostAdmin(ctx, 'Listing conflicts past the scope check');
  const page = await ctx.store.conflicts.list({
    tenantId: reach.everyTenant ? ALL_TENANTS : ctx.tenantId,
    status,
    limit: pageLimit(opts.limit),
    after: opts.after,
  });
  return { conflicts: page.rows.map((row) => row.conflict), next: page.next };
}

/** Each page a paged list answers from `start`, the largest page at a time, for the verbs that
 * print every conflict. */
export function conflictPages(
  read: (page: ConflictPageOptions) => Promise<ConflictPage>,
  start?: KeysetPosition,
): AsyncGenerator<ConflictPage> {
  return keysetPages((after) => read({ limit: MAX_LIST_LIMIT, after }), start);
}

/** A page of the pairs a small model sorted, with the notes they name by id. */
export interface SortedPairPage {
  readonly pairs: readonly SortedPair[];
  readonly notes: ReadonlyMap<string, MemoryEntry>;
}

/** Each page of the sorted pairs of every tenant whose two notes are both live; none from a store
 * that keeps none. It reaches every tenant, so the host admin only. */
export async function* sortedPairPages(
  ctx: ContextWith<'consolidation'>,
): AsyncGenerator<SortedPairPage> {
  requireHostAdmin(ctx, 'Reading every tenant');
  let after: string | undefined;
  do {
    const page = await ctx.store.consolidation.sortedPairs?.({ limit: MAX_LIST_LIMIT, after });
    if (!page) return;
    const ids = [...new Set(page.pairs.flatMap((p) => [p.older, p.newer]))];
    const rows = await ctx.store.entriesByIds(ids, ALL_TENANTS);
    yield { pairs: page.pairs, notes: new Map(rows.map((row) => [row.id, row])) };
    after = page.next ?? undefined;
  } while (after);
}
