// A sleep-merged row copies its sources' texts, so retiring a text must reach the row too. A removal
// reaches it at once (merge-undo.ts). SHORTCUT: a supersede waits for the next sleep's check, which
// sees a dormant row only once restored.
import { generateId, REFINED_TAG, type MemoryEntry } from './entry.js';
import { duplicateKey, heldTexts, mergedHeader, mergedText } from '../util/same-text.js';
import { isSuperseded } from './liveness.js';
import { savedAtWithout } from './saved-day.js';
import { INVALIDATED_TAG, isOutOfDate, isReplacedByDecision } from './stale-mark.js';

/** True for a source whose text is out of date, so no merged row may hold it. */
export const isRetired = (row: MemoryEntry): boolean => isSuperseded(row) || isOutOfDate(row);

/**
 * The row that replaces a merged row once its retired texts leave: undefined when it holds none,
 * null when nothing else is left.
 */
function mergedSuccessor(
  row: MemoryEntry,
  retired: (text: string) => boolean,
  retiredIds: ReadonlySet<string>,
  sources: readonly MemoryEntry[],
): MemoryEntry | null | undefined {
  const texts = heldTexts(row);
  const kept = texts.filter((t) => !retired(t));
  if (kept.length === texts.length) return undefined;
  if (kept.length === 0) return null;
  const count = `${kept.length} related ${kept.length === 1 ? 'memory' : 'memories'}`;
  const header = row.content
    .slice(0, row.content.indexOf('\n\n'))
    .replace(/\d+ related memor(?:y|ies)/, count);
  // A new id, as a fresh merge would get; age and half-life carry over so the rewrite buys the row
  // no extra life.
  const parents = row.parents.filter((id) => !retiredIds.has(id));
  const gone = sources.filter((source) => retiredIds.has(source.id));
  return {
    ...row,
    id: generateId('sem'),
    content: mergedText(header, kept),
    parents,
    earliestAt: savedAtWithout(row, gone, parents, sources),
    conflictsWith: [],
  };
}

/** A model's paragraph (`hippo refine`) shows no source text to cut, so its sources' own texts stand
 * in for it. A person's text stays. */
function cuttable(row: MemoryEntry, sources: readonly MemoryEntry[]): MemoryEntry {
  if (!row.tags.includes(REFINED_TAG) || row.confidence === 'verified') return row;
  // SHORTCUT: a faded or lost source would take its text along, so the paragraph stays whole.
  // Reading the dormant sources too would let more paragraphs be cut.
  if (sources.length < row.parents.length) return row;
  const texts = sources.map((s) => s.content);
  return {
    ...row,
    content: mergedText(mergedHeader(texts.length), texts),
    tags: row.tags.filter((tag) => tag !== REFINED_TAG),
  };
}

/** An invalidation that named a source's word marked the merged row for it, so once that text leaves,
 * the mark goes too. */
function withoutSourcesMark(row: MemoryEntry, retired: readonly MemoryEntry[]): MemoryEntry {
  const isMarked = ({ tags }: MemoryEntry) => tags.includes(INVALIDATED_TAG);
  if (!isMarked(row) || !retired.some(isMarked)) return row;
  const tags = row.tags.filter((tag) => tag !== INVALIDATED_TAG);
  const isStale = row.confidence === 'stale' && !isReplacedByDecision(row);
  return { ...row, tags, confidence: isStale ? 'inferred' : row.confidence };
}

/**
 * Sleep's check on a merged row: drops texts whose source was superseded, invalidated, or replaced by
 * a decision since the merge, or that a rejection now covers.
 */
export function successorAfterRetirement(
  row: MemoryEntry,
  byId: ReadonlyMap<string, MemoryEntry>,
  rejected: (text: string) => boolean,
): MemoryEntry | null | undefined {
  if (row.source !== 'consolidation' || isSuperseded(row)) return undefined;
  const sources = row.parents.flatMap((id) => byId.get(id) ?? []);
  const retiredIds = new Set(
    sources.filter((s) => isRetired(s) || rejected(s.content)).map((s) => s.id),
  );
  const live = new Set(
    sources.filter((s) => !retiredIds.has(s.id)).map((s) => duplicateKey(s.content)),
  );
  const gone = new Set(
    sources.filter((s) => retiredIds.has(s.id)).map((s) => duplicateKey(s.content)),
  );
  const retired = (text: string): boolean =>
    (gone.has(duplicateKey(text)) && !live.has(duplicateKey(text))) || rejected(text);
  if (retiredIds.size === 0) return mergedSuccessor(row, retired, retiredIds, sources);
  const marked = sources.filter((s) => retiredIds.has(s.id));
  const cut = withoutSourcesMark(cuttable(row, sources), marked);
  return mergedSuccessor(cut, retired, retiredIds, sources);
}

// Half-life scale for the sources of an accepted merge: they decay sooner but stay recoverable.
export const MERGE_SOURCE_HALF_LIFE_FACTOR = 0.3;
