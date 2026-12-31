// Which memories sleep may never delete, and how an outcome mark changes an entry.
import { SESSION_DIGEST_TAG } from '../session/session-digest-row.js';
import { AGENT_MEMORY_TAGS, AGENT_MEMORY_TOOLS, toolSourcePrefix } from './agent-memory-tools.js';
import {
  CHURN_STALE_TAG,
  COMPACTION_MEMORY_TAG,
  EXTRACTED_TAG,
  markRetrieved,
  RECALL_ONLY_TAGS,
  REFINED_TAG,
  USER_RULE_TAG,
  type MemoryEntry,
} from './entry.js';
import { isQuarantineScope, isSuperseded } from './liveness.js';
import { oldestSavedAt } from './saved-day.js';
import { INVALIDATED_TAG, SUPERSEDED_TAG } from './stale-mark.js';
import { calculateStrength, EMOTIONAL_MULTIPLIERS, type StrengthModel } from './strength.js';
import { searchTags, UNTRUSTED_TAGS } from '../util/trust-tags.js';

/** An imported agent memory is kept for good: the agent's note file is its record. It needs its
 * tool's tag and a source with that tool's prefix, since merge copies source tags onto rows
 * whose source is 'consolidation'. */
export interface KeepPair {
  readonly tag: string;
  readonly sourcePrefix: string;
}
export const KEEP_PAIRS: readonly KeepPair[] = AGENT_MEMORY_TOOLS.map((t) => ({
  tag: t.tag,
  sourcePrefix: toolSourcePrefix(t.id),
}));

export function isKeptForGood(
  entry: Pick<MemoryEntry, 'tags' | 'source' | 'supersededBy'>,
): boolean {
  return (
    !isSuperseded(entry) &&
    KEEP_PAIRS.some((p) => entry.tags.includes(p.tag) && entry.source.startsWith(p.sourcePrefix))
  );
}

/** True for a row that waits in the review queue or was rejected: no automatic pass touches it. */
export function staysForReview(row: Pick<MemoryEntry, 'scope' | 'supersededBy'>): boolean {
  return isQuarantineScope(row.scope) && !isSuperseded(row);
}

export function canAutoDelete(
  entry: Pick<MemoryEntry, 'pinned' | 'kind' | 'tags' | 'source' | 'supersededBy' | 'scope'>,
): boolean {
  return !entry.pinned && entry.kind !== 'raw' && !isKeptForGood(entry) && !staysForReview(entry);
}

/** Counts the outcome and scores the entry at `now`; calculateStrength turns the counts into a
 * reward factor on the half-life, so there is no fixed delta here. */
export function applyOutcome(
  entry: MemoryEntry,
  good: boolean,
  now: Date,
  model: StrengthModel,
): MemoryEntry {
  const updated: MemoryEntry = {
    ...entry,
    outcomeScore: good ? 1 : -1,
    outcomePositive: (entry.outcomePositive ?? 0) + (good ? 1 : 0),
    outcomeNegative: (entry.outcomeNegative ?? 0) + (good ? 0 : 1),
  };
  updated.strength = calculateStrength(updated, now, model);
  return updated;
}

/** applyOutcome as a served outcome applies it: a good outcome reconfirms the entry, so its
 * churn-stale tag goes. */
export function entryAfterOutcome(
  entry: MemoryEntry,
  good: boolean,
  now: Date,
  model: StrengthModel,
): MemoryEntry {
  const updated = applyOutcome(entry, good, now, model);
  if (!good || !updated.tags.includes(CHURN_STALE_TAG)) return updated;
  return { ...updated, tags: updated.tags.filter((t) => t !== CHURN_STALE_TAG) };
}

// Tags hippo sets to say how to treat one row; a copy that takes them over would be treated as that row.
const OWN_ROW_TAGS: ReadonlySet<string> = new Set([
  ...AGENT_MEMORY_TAGS,
  ...RECALL_ONLY_TAGS,
  CHURN_STALE_TAG,
  COMPACTION_MEMORY_TAG,
  EXTRACTED_TAG,
  INVALIDATED_TAG,
  REFINED_TAG,
  SESSION_DIGEST_TAG,
  SUPERSEDED_TAG,
  USER_RULE_TAG,
  'captured',
  'dag-entity-profile',
  'dag-summary',
  'git-learned',
]);

type Inherited = Readonly<Pick<MemoryEntry, 'outcomePositive' | 'outcomeNegative'>> & {
  readonly tags: readonly string[];
};

/** What `kept` holds once it takes over from a deleted copy of its text; null when nothing is new. */
export function takenOver(
  kept: Inherited,
  gone: Inherited,
): Required<Pick<MemoryEntry, 'tags' | 'outcomePositive' | 'outcomeNegative'>> | null {
  // A person's copy of a line that a file holds too stays their own words.
  const added = searchTags(gone.tags).filter((t) => !OWN_ROW_TAGS.has(t) && !kept.tags.includes(t));
  const good = Math.max(kept.outcomePositive ?? 0, gone.outcomePositive ?? 0);
  const bad = Math.max(kept.outcomeNegative ?? 0, gone.outcomeNegative ?? 0);
  const same = good === (kept.outcomePositive ?? 0) && bad === (kept.outcomeNegative ?? 0);
  if (same && added.length === 0) return null;
  return { tags: [...kept.tags, ...added], outcomePositive: good, outcomeNegative: bad };
}

// Only `remember` rows count: an import, a capture or sleep itself can read one saying twice.
function isSaying(row: MemoryEntry): boolean {
  return (
    (row.source === 'cli' || row.source === 'cli-global') &&
    row.confidence !== 'stale' &&
    !row.tags.some((t) => OWN_ROW_TAGS.has(t) || UNTRUSTED_TAGS.includes(t))
  );
}

/** `kept` with the first date and one more recall when it and `gone`, a copy of its text, were both
 * saved by `remember`; null otherwise. */
export function saidAgain(
  kept: MemoryEntry,
  gone: MemoryEntry,
  now: Date,
  model: StrengthModel,
): MemoryEntry | null {
  if (!isSaying(kept) || !isSaying(gone)) return null;
  const weight = (row: MemoryEntry): number => EMOTIONAL_MULTIPLIERS[row.emotionalValence];
  const both: MemoryEntry = {
    ...kept,
    // One saying can be an --error; its `error` tag comes along, so its weight must too.
    emotionalValence: (weight(gone) > weight(kept) ? gone : kept).emotionalValence,
    earliestAt: oldestSavedAt([kept.id, gone.id], [kept, gone]) ?? kept.earliestAt,
    retrievalCount: Math.max(kept.retrievalCount, gone.retrievalCount),
    halfLifeDays: Math.max(kept.halfLifeDays, gone.halfLifeDays),
  };
  const later = Math.max(Date.parse(kept.lastRetrieved), Date.parse(gone.lastRetrieved));
  const [next] = markRetrieved([both], new Date(later), model);
  return { ...next, strength: calculateStrength(next, now, model) };
}
