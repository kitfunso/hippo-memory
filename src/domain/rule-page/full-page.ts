// A page that is too long for one session start: when a run joins its lines, and from which notes. Pure.
import { byTime, linesIn, PAGE_TOKENS, pageLine, pageText } from './page.js';
import type { Line, Note, RulePage } from './page.js';

// New notes after which a page is joined again.
const JOIN_NOTES = 10;

// Not `lines.length`: a line that may not print would keep the page full for ever.
export const isFull = (lines: readonly Line[]): boolean =>
  linesIn(pageText(lines, PAGE_TOKENS)) < linesIn(pageText(lines, Number.MAX_SAFE_INTEGER));

export const joinDue = ({ joinTry, nextId }: RulePage, today: string): boolean =>
  joinTry === undefined ||
  nextId - joinTry.nextId >= JOIN_NOTES ||
  (joinTry.day !== undefined && joinTry.day !== today);

/** The cited notes. A line in the words of one of its notes shows the newest such note only, so a
 * rule that it replaced cannot come back. */
export function notesToJoin({ notes, page }: RulePage): Note[] {
  const lines = page?.lines ?? [];
  const shared = (id: number): boolean => lines.filter((l) => l.from.includes(id)).length > 1;
  const seen = new Set(
    lines.flatMap((line) => {
      const mine = notes.filter((n) => line.from.includes(n.id));
      const own = byTime(mine.filter((n) => pageLine(n.rule) === line.text)).at(-1);
      return own ? line.from.filter((id) => id === own.id || shared(id)) : line.from;
    }),
  );
  return notes.filter((n) => seen.has(n.id));
}
