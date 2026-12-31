// The sentences beside a line that hippo saved by itself, kept in the lead-in of its row.
interface WithLeadIn {
  readonly leadIn?: string | null;
}

/** The lead-in of a line that hippo saved by itself: the sentences that stood beside it. They are
 * context, so they are no part of what the row says. */
const BESIDE_OPENING = '(beside this line: ';
const LINE_PLACE = '[...]';

/** `before` and `after` as a lead-in, `[...]` in the place of the saved line. */
export function besideText(before: string, after: string): string {
  const sides = [before, after].map((side) => side.replaceAll(LINE_PLACE, '...'));
  return `${BESIDE_OPENING}${[sides[0], LINE_PLACE, sides[1]].filter(Boolean).join(' ')})`;
}

/** Each sentence beside the line, or null for a lead-in that is no neighbours. */
export function besideParts(leadIn: string | null | undefined): string[] | null {
  if (!leadIn?.startsWith(BESIDE_OPENING)) return null;
  const sides = leadIn.slice(BESIDE_OPENING.length).replace(/\)$/, '').split(LINE_PLACE);
  return sides.map((side) => side.trim()).filter(Boolean);
}

/** The lead-in that is part of what the row says. */
export function ownLeadIn({ leadIn }: WithLeadIn): string | null | undefined {
  return leadIn?.startsWith(BESIDE_OPENING) ? null : leadIn;
}

/** The row as a copy, a newer version or another store takes it: the line without its neighbours. */
export function withoutNeighbours<T extends WithLeadIn>(row: T): T {
  return ownLeadIn(row) === row.leadIn ? row : { ...row, leadIn: null };
}

/** The row as a prompt shows it. A pin goes into each prompt, so its neighbours would take the room
 * of another rule. */
export function inPrompt<T extends WithLeadIn & { readonly pinned: boolean }>(row: T): T {
  return row.pinned ? withoutNeighbours(row) : row;
}

/** The SQL twin of the test in ownLeadIn. */
export const IS_BESIDE_SQL = `substr(lead_in, 1, ${BESIDE_OPENING.length}) = '${BESIDE_OPENING}'`;
