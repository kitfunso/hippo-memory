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
  | (EventBase & { readonly kind: 'asked' | 'wrong' | 'kept' })
  | (EventBase & { readonly kind: 'request'; readonly hash: string });

const sameQuestion = (a: GuardEvent, b: GuardEvent): boolean =>
  a.guard === b.guard && a.session === b.session && a.turn === b.turn;

/** One `wrong` since `created` is enough: the agent is nearly always right when it says so. */
export function isOff(events: readonly GuardEvent[], guard: string, created: string): boolean {
  return events.some((e) => e.guard === guard && e.kind === 'wrong' && e.at >= created);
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

/** `wrong` when the first line of `reply` that is not empty starts with "Not broken", else `kept`. */
export function answerOf(reply: string): 'wrong' | 'kept' {
  const first = reply.split('\n').find((line) => line.trim() !== '') ?? '';
  return /^\W*not broken\b/i.test(first) ? 'wrong' : 'kept';
}
