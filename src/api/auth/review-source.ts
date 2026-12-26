// Whether the rows a held item was made from still read as they did when it was held.
import type { MemoryEntry } from '../../base/memory/entry.js';
import { isSuperseded } from '../../base/memory/liveness.js';
import { ConflictError } from '../../base/errors/api-errors.js';
import type { QuarantinedMemory } from '../../base/ports/store.js';
import {
  promotionSourceOf,
  type ReviewKind,
  reviewKindOf,
} from '../../base/records/review-kind.js';
import { isPromotionSource } from '../../base/scope/recall-scope.js';
import { duplicateKey, heldTexts, identityText } from '../../base/util/same-text.js';
import type { ContextWith } from '../types.js';

/** What a reviewer does with a changed source; each surface shows it, so it names no CLI-only step. */
export function staleAdvice(kind: ReviewKind): string {
  return kind === 'promotion' ? 'reject it, then promote the new row' : 'reject it';
}

type Record = Pick<QuarantinedMemory, 'memoryId' | 'reason' | 'status' | 'originalScope'>;

/** A store with no text read calls each lost source changed. */
export type SourceContext = ContextWith<never, 'captures'>;

/** `rows` holds every stored parent of `held`, and may hold other rows. */
async function sourceChanged(
  ctx: SourceContext,
  record: Record,
  held: MemoryEntry,
  rows: ReadonlyMap<string, MemoryEntry>,
): Promise<boolean> {
  const now = held.parents.flatMap((id) => rows.get(id) ?? []);
  const live = new Set(now.map((s) => duplicateKey(s.content)));
  const texts = heldTexts(held);
  const wanted = new Set(texts.map(duplicateKey));
  if (now.some(isSuperseded) || [...live].some((key) => !wanted.has(key))) return true;
  const gone = texts.filter((text) => !live.has(duplicateKey(text)));
  if (gone.length === 0) return false;
  // Sleep keeps the stronger of two equal rows, so a source can live on under another id.
  const holders = await ctx.store.captures?.textsHolding(ctx.tenantId, gone, {
    scope: record.originalScope,
  });
  const copies = new Set(
    holders
      ?.filter((row) => row.originProject === held.originProject && !row.supersededBy)
      .map((row) => duplicateKey(identityText(row))),
  );
  return gone.some((text) => !copies.has(duplicateKey(text)));
}

async function entriesById(ctx: ContextWith<never>, ids: readonly string[]) {
  const rows = await ctx.store.entriesByIds(ids, ctx.tenantId);
  return new Map(rows.map((row) => [row.id, row]));
}

/** A promotion is stale when its source no longer reads as it did when the copy was made. */
function promotionChanged(
  record: Record,
  held: MemoryEntry,
  rows: ReadonlyMap<string, MemoryEntry>,
): boolean {
  const asked = promotionSourceOf(record.reason);
  const source = asked && rows.get(asked.id);
  if (!source || isSuperseded(source) || identityText(source) !== identityText(held)) return true;
  const moved =
    (source.scope ?? null) !== asked.scope || (source.originProject || null) !== asked.project;
  return moved || !isPromotionSource(source);
}

/** The ids among the pending `records` whose source changed: two batch reads, none when no pending
 * record is a merge or a promotion, and one more read for each merge that lost a source. */
export async function changedSources(
  ctx: SourceContext,
  records: readonly Record[],
): Promise<ReadonlySet<string>> {
  // A decision fades or replaces the sources itself, so a decided item is never stale.
  const sourced = records.filter(
    (r) => r.status === 'pending' && ['merge', 'promotion'].includes(reviewKindOf(r.reason)),
  );
  if (sourced.length === 0) return new Set();
  const held = await entriesById(
    ctx,
    sourced.map((r) => r.memoryId),
  );
  const sources = await entriesById(ctx, [
    ...new Set([
      ...[...held.values()].flatMap((h) => h.parents),
      ...sourced.flatMap((r) => promotionSourceOf(r.reason)?.id ?? []),
    ]),
  ]);
  const changed = new Set<string>();
  for (const record of sourced) {
    // A forgotten held row is left for the store to answer.
    const row = held.get(record.memoryId);
    if (!row) continue;
    const stale =
      reviewKindOf(record.reason) === 'promotion'
        ? promotionChanged(record, row, sources)
        : await sourceChanged(ctx, record, row, sources);
    if (stale) changed.add(record.memoryId);
  }
  return changed;
}

/** The 409 for an accept of an item whose source changed; reject stays open. */
export async function refuseChangedSource(
  ctx: SourceContext,
  record: Record | null | undefined,
): Promise<void> {
  if (!record || !(await changedSources(ctx, [record])).has(record.memoryId)) return;
  const advice = staleAdvice(reviewKindOf(record.reason));
  throw new ConflictError(`the source of ${record.memoryId} changed after it was held; ${advice}`);
}
