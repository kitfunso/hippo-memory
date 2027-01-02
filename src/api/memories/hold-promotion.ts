// A promote with `to` on a shared store: a copy that waits for an admin, its source left as it was.
import { createHash } from 'node:crypto';
import { BadRequestError, ConflictError } from '../../base/errors/api-errors.js';
import { createMemory, withoutCaptureTags, type MemoryEntry } from '../../base/memory/entry.js';
import { savedAt } from '../../base/memory/saved-day.js';
import { promotionReason } from '../../base/records/review-kind.js';
import {
  assertGrantableScope,
  assertScopeRequestAllowed,
  isPromotionSource,
  isQuarantineScope,
  quarantineScopeFor,
  RECALL_DEFAULT_DENY_SCOPES,
} from '../../base/scope/recall-scope.js';
import { StoreNotPortedError } from '../../base/util/store-blocked.js';
import { identityText } from '../../base/util/same-text.js';
import { sourcedReviewWriterOf } from '../../domain/trust/quarantine.js';
import type { ContextWith } from '../types.js';
import type { ReviewGroup } from './write-screen.js';
import { ownLeadIn } from '../../base/util/beside-line.js';

type PromotionContext = ContextWith<never, ReviewGroup>;

/** The scope the copy goes live in: null for `company`. */
function targetScope(ctx: PromotionContext, to: string): string | null {
  if (to === 'company') return null;
  if (to === '') throw new BadRequestError('`to` is empty: name `company` or a scope');
  if (isQuarantineScope(to)) throw new BadRequestError(`${to} is the review queue's own scope`);
  if (RECALL_DEFAULT_DENY_SCOPES.some((denied) => denied === to)) {
    throw new BadRequestError(`${to} is read by no one, so nothing can be shared into it`);
  }
  assertScopeRequestAllowed(ctx.actor, to);
  assertGrantableScope(to, 'grant');
  return to;
}

/** One request, one id: the same row to the same target finds its first answer. A row that changed
 * in place is a new request. */
function promotionId(tenantId: string, row: MemoryEntry, scope: string | null): string {
  const now = [row.id, row.scope ?? null, row.originProject || null, identityText(row)];
  const key = JSON.stringify(['promotion', tenantId, scope, ...now]);
  return `g_${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
}

/** Throws the 409 for a request that was made before. */
async function refuseRepeat(
  ctx: PromotionContext,
  sourceId: string,
  heldId: string,
): Promise<void> {
  const record = await ctx.store.quarantine?.readQuarantined?.(ctx.tenantId, heldId);
  if (!record) return;
  const waits = record.status === 'pending';
  let state = waits ? 'already waits for an admin' : `was ${record.status}`;
  if (record.content === null) {
    state = `${waits ? 'waits' : state}, but its copy was deleted; promote a new row`;
  }
  throw new ConflictError(`Refusing to promote ${sourceId}: ${heldId} ${state}`);
}

/** Field by field, never a spread: pins, links, counts and the owner stay with the source. */
function copyOf(
  ctx: PromotionContext,
  row: MemoryEntry,
  id: string,
  scope: string | null,
): MemoryEntry {
  const copy = createMemory(
    row.content,
    {
      leadIn: ownLeadIn(row),
      tags: withoutCaptureTags(row.tags),
      layer: row.layer,
      emotionalValence: row.emotionalValence,
      schemaFit: row.schemaFit,
      confidence: row.confidence,
      traceOutcome: row.traceOutcome,
      tenantId: ctx.tenantId,
      scope: quarantineScopeFor(scope),
      source: `promoted:${row.originProject ?? ''}`,
      baseHalfLifeDays: ctx.config.defaultHalfLifeDays,
    },
    ctx.infra.clock(),
  );
  return { ...copy, id, originProject: '', earliestAt: savedAt(row) };
}

/** Writes the held copy and its review record; answers the copy's id. */
export async function holdPromotion(
  ctx: PromotionContext,
  row: MemoryEntry,
  to: string,
): Promise<string> {
  if (!isPromotionSource(row)) {
    throw new BadRequestError(`Refusing to promote ${row.id}: rows in ${row.scope} stay there`);
  }
  const scope = targetScope(ctx, to);
  if (row.originProject === '' && (row.scope ?? null) === scope) {
    throw new BadRequestError(`${row.id} is already shared there`);
  }
  const writer = sourcedReviewWriterOf(ctx.store);
  if (!writer) throw new StoreNotPortedError(ctx.store.kind, 'quarantine.readQuarantined');
  const id = promotionId(ctx.tenantId, row, scope);
  await refuseRepeat(ctx, row.id, id);
  const reason = promotionReason({
    id: row.id,
    scope: row.scope ?? null,
    project: row.originProject || null,
    askedBy: ctx.actor.owner ?? ctx.actor.subject,
  });
  try {
    await writer.writeConnectorEntry({
      entry: copyOf(ctx, row, id, scope),
      actor: ctx.actor.subject,
      quarantine: { originalScope: scope, reason },
    });
  } catch (err) {
    // A parallel request took the id first.
    await refuseRepeat(ctx, row.id, id);
    throw err;
  }
  return id;
}
