// Puts the best pieces of long found notes in place of their whole text, for each surface's recall.
import type { HippoConfig } from '../../base/config/config.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { shownText } from '../../base/memory/lead-in.js';
import type { SearchResult } from '../../base/rank/search-types.js';
import { answerKeys, dropLaterCopies } from '../../base/util/same-text.js';
import { estimateTokens } from '../../base/util/token-text.js';
import { showPieces } from '../../domain/search/note-pieces.js';
import type { RecallResult } from './types.js';

/** Whether recall shows a long note by its best pieces. */
export const cutsLongNotes = ({ keySentences }: Partial<HippoConfig>): boolean =>
  keySentences?.enabled === true;

/** The row as recall prints it. */
export function shownEntry({ entry, pieces }: Pick<SearchResult, 'entry' | 'pieces'>): MemoryEntry {
  return pieces ? { ...entry, content: pieces.text } : entry;
}

/** The ids that show whole: a merged row, since other rows hide behind the texts it holds, and each
 * of those rows, so that they still hide when it shows and are all there when it does not. */
function wholeIds(rows: readonly MemoryEntry[]): Set<string> {
  const merged = rows.filter((row) => answerKeys(row).length > 1 || row.source === 'consolidation');
  const held = new Set(merged.flatMap((row) => answerKeys(row).slice(1)));
  const hidden = rows.filter((row) => held.has(answerKeys(row)[0]));
  return new Set([...merged, ...hidden].map((row) => row.id));
}

/** The ranked rows without copies, each long one with the pieces to show; `room` is what the memories
 * may spend. */
export function withPieces(
  ranked: readonly SearchResult[],
  query: string,
  room: number,
): SearchResult[] {
  const results = dropLaterCopies(ranked, (r) => r.entry);
  const whole = wholeIds(results.map((r) => r.entry));
  const rows = results.map(({ entry }) => {
    const { id, content, leadIn } = entry;
    return { id, content, leadIn, whole: whole.has(id) };
  });
  return showPieces(rows, query, room).map(({ at, pieces }) => {
    if (!pieces) return results[at];
    const cut = { ...results[at], pieces };
    return { ...cut, tokens: estimateTokens(shownText(shownEntry(cut))) };
  });
}

/** Cuts the long notes of a composed answer in place of their whole text; each row stays in its
 * place. */
export function cutAnswer(
  result: RecallResult,
  entries: readonly MemoryEntry[],
  query: string,
  room: number,
): void {
  const whole = wholeIds(entries);
  const rows = result.results.map(({ id, content, leadIn, isSummary }) => {
    return { id, content, leadIn, whole: isSummary || whole.has(id) };
  });
  for (const { at, pieces } of showPieces(rows, query, room)) {
    if (!pieces) continue;
    const { text, wholeChars } = pieces;
    result.results[at] = { ...result.results[at], content: text, wholeChars };
  }
  result.tokens = result.results.reduce((sum, r) => sum + estimateTokens(shownText(r)), 0);
}
