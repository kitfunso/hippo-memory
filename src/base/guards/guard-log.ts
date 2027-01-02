// The records of a guard and the rules that read its log. No file access.

export interface GuardRecord {
  /** Absolute path of the note file. */
  readonly note: string;
  /** Of the note's text below its frontmatter. */
  readonly hash: string;
  /** ISO time. */
  readonly created: string;
}

interface EventBase {
  readonly at: string;
  /** The guard's id. */
  readonly guard: string;
  readonly session: string;
  readonly turn: string;
}

export type GuardEvent =
  /** `unread`: a stop at which a guard could not see all the work; it names no guard. `failed`: a
   * rule check threw or took too long; `guard` holds its id. `told`: a chat start named the rule
   * check to the user. `off`: the user stopped it. These two belong to no session and no turn. */
  | (EventBase & {
      readonly kind: 'asked' | 'wrong' | 'kept' | 'unread' | 'failed' | 'told' | 'off';
    })
  | (EventBase & { readonly kind: 'request'; readonly hash: string });

const sameQuestion = (a: GuardEvent, b: GuardEvent): boolean =>
  a.guard === b.guard && a.session === b.session && a.turn === b.turn;

/** Listing and disabling must count the same answers. */
export function guardCounts(events: readonly GuardEvent[], guard: string, created: string) {
  // By the time of the question: its answer can come after the guard was added again.
  const asked = events.filter((e) => e.kind === 'asked' && e.guard === guard && e.at >= created);
  const wrong = events.filter((e) => e.kind === 'wrong' && asked.some((q) => sameQuestion(q, e)));
  return { asked: asked.length, wrong: wrong.length };
}

/** Whether the log holds `kind` for this rule check. A rule that is typed again gets a new id. */
export const hasEvent = (
  events: readonly GuardEvent[],
  guard: string,
  kind: 'told' | 'off',
): boolean => events.some((e) => e.kind === kind && e.guard === guard);

/** How many turns since `since` (ISO) had work that a guard could not look at. */
export function unreadTurns(events: readonly GuardEvent[], since: string): number {
  const unread = events.filter((e) => e.kind === 'unread' && e.at >= since);
  return new Set(unread.map((e) => `${e.session} ${e.turn}`)).size;
}

/** The latest `asked` event of this session and turn that has no answer, or undefined. */
export function openQuestion(
  events: readonly GuardEvent[],
  session: string,
  turn: string,
): GuardEvent | undefined {
  const answered = (q: GuardEvent): boolean =>
    events.some((a) => (a.kind === 'wrong' || a.kind === 'kept') && sameQuestion(a, q));
  return events
    .filter((e) => e.kind === 'asked' && e.session === session && e.turn === turn && !answered(e))
    .at(-1);
}

/** `wrong` when the first line of `reply` that is not empty starts with "Not broken", else `kept`:
 * after "Broken" and "Ordered" the check stays on. */
export function answerOf(reply: string): 'wrong' | 'kept' {
  const first = reply.split('\n').find((line) => line.trim() !== '') ?? '';
  return /^\W*not broken\b/i.test(first) ? 'wrong' : 'kept';
}
