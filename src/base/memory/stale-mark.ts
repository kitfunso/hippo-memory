import type { MemoryEntry } from './entry.js';

/** The tag invalidation puts on a memory it weakened, and a close on the memory of its object. */
export const INVALIDATED_TAG = 'invalidated';

/** The tag a new decision, policy or other object puts on the memory it replaced. */
export const SUPERSEDED_TAG = 'superseded';

/** True for a memory that a decision or another object replaced, and for a fact read out of a replaced
 * one: it stays on record, weakened, but its text is out of date. */
export function isReplacedByDecision(entry: Pick<MemoryEntry, 'confidence' | 'tags'>): boolean {
  return entry.confidence === 'stale' && entry.tags.includes(SUPERSEDED_TAG);
}

/** True for a memory whose text is out of date: a newer one replaced it, or an invalidation named it. */
export const isOutOfDate = (entry: Pick<MemoryEntry, 'confidence' | 'tags'>): boolean =>
  isReplacedByDecision(entry) ||
  (entry.confidence === 'stale' && entry.tags.includes(INVALIDATED_TAG));

/** What the act that retired a row records in the row's `remember` audit row: ids and kinds, never typed
 * words. A supersede has an audit row of its own, and a replaced object's row holds its own link. */
export type RetiredNote =
  | { readonly by: 'invalidate' }
  | { readonly by: 'replaced'; readonly kind: string; readonly replacedBy: string };

/** The row marked stale under tag `marker`, its half-life halved only when it is not already stale under that
 * marker: repeating the act changes nothing, and a marker copied onto a fresh row does not block the first halving. */
export function markStale(entry: MemoryEntry, marker: string): MemoryEntry {
  const tagged = entry.tags.includes(marker);
  if (tagged && entry.confidence === 'stale') return { ...entry };
  return {
    ...entry,
    confidence: 'stale',
    halfLifeDays: Math.max(1, Math.floor(entry.halfLifeDays / 2)),
    tags: tagged ? entry.tags : [...entry.tags, marker],
  };
}
