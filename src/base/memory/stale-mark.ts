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

/** The acts whose note a retired row's `remember` audit row holds; supersede has an audit row of its own. */
export const RETIRED_BY = [
  'invalidate',
  'commit',
  'replaced',
  'closed',
  'source_replaced',
] as const;

/** What one act that retired a row records about it. A type, not an interface, so it is JSON. */
export type RetiredNote = {
  readonly by: (typeof RETIRED_BY)[number];
  readonly kind?: string;
  readonly reason?: string;
  readonly replacedBy?: string;
  /** The row was retired before this act. */
  readonly again?: true;
};

/** The note of an act on `before`: on a row already retired, only a new reason or replacement counts. */
export function retiredNote(
  before: Pick<MemoryEntry, 'confidence' | 'tags' | 'supersededBy'>,
  note: RetiredNote,
): RetiredNote | undefined {
  if (!isOutOfDate(before) && !before.supersededBy) return note;
  const adds = note.reason !== undefined || note.replacedBy !== undefined;
  return adds ? { ...note, again: true } : undefined;
}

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
