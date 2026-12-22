// Whether the rows a held item was made from still read as they did when it was held.
import type { MemoryEntry } from '../../base/memory/entry.js';
import { isSuperseded } from '../../base/memory/liveness.js';
import { ConflictError } from '../../base/errors/api-errors.js';
import type { QuarantinedMemory } from '../../base/ports/store.js';
import { type ReviewKind, reviewKindOf } from '../../base/records/review-kind.js';
import { duplicateKey, heldTexts } from '../../base/util/same-text.js';
import type { ContextWith } from '../types.js';

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && [...a].every((value) => b.has(value));

/** What a reviewer does with a changed source; each surface shows it, so it names no CLI-only step. */
export function staleAdvice(_kind: ReviewKind): string {
  return 'reject it';
}

type Record = Pick<QuarantinedMemory, 'memoryId' | 'reason'>;

/** `rows` holds every live parent of `held`, and may hold other rows. */
function changedAmong(record: Record, held: MemoryEntry, rows: ReadonlyMap<string, MemoryEntry>) {
  if (reviewKindOf(record.reason) !== 'merge') return false;
  const now = held.parents.flatMap((id) => rows.get(id) ?? []);
  // Texts, not ids: the sleep that held it may have deleted an equal copy of a source.
  const live = new Set(now.map((s) => duplicateKey(s.content)));
  const texts = new Set(heldTexts(held).map(duplicateKey));
  return now.some(isSuperseded) || !sameSet(live, texts);
}

async function entriesById(ctx: ContextWith<never>, ids: readonly string[]) {
  const rows = await ctx.store.entriesByIds(ids, ctx.tenantId);
  return new Map(rows.map((row) => [row.id, row]));
}

/** The ids among `records` whose source changed: two batch reads, none when no record is a merge. */
export async function changedSources(
  ctx: ContextWith<never>,
  records: readonly Record[],
): Promise<ReadonlySet<string>> {
  const merges = records.filter((r) => reviewKindOf(r.reason) === 'merge');
  if (merges.length === 0) return new Set();
  const held = await entriesById(
    ctx,
    merges.map((r) => r.memoryId),
  );
  const sources = await entriesById(ctx, [
    ...new Set([...held.values()].flatMap((h) => h.parents)),
  ]);
  return new Set(
    merges.flatMap((record) => {
      // A forgotten held row is left for the store to answer.
      const row = held.get(record.memoryId);
      return row && changedAmong(record, row, sources) ? [record.memoryId] : [];
    }),
  );
}

/** The 409 for an accept of an item whose source changed; reject stays open. */
export async function refuseChangedSource(
  ctx: ContextWith<never>,
  record: Record | null | undefined,
): Promise<void> {
  if (!record || !(await changedSources(ctx, [record])).has(record.memoryId)) return;
  const advice = staleAdvice(reviewKindOf(record.reason));
  throw new ConflictError(`the source of ${record.memoryId} changed after it was held; ${advice}`);
}
