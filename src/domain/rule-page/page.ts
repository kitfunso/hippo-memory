// The rule page: one page of the user's own rules, made from the messages they typed. Pure: no clock,
// no file and no model call.

/** One message the user typed, with paste blocks out and secrets masked. */
export interface Message {
  readonly at: string;
  readonly session: string;
  /** The project it was typed in; null outside a project. */
  readonly project: string | null;
  readonly text: string;
}

/** One rule the user stated once, with the words that prove it. */
export interface Note {
  readonly id: number;
  readonly rule: string;
  /** 'always', or the kind of task. */
  readonly applies: string;
  /** Time of the newest message that holds the quote. */
  readonly at: string;
  /** Set only when all messages that hold the quote come from one project. */
  readonly project: string | null;
  readonly quote: string;
}

export interface Line {
  /** Stays the same until the next build, so `hippo rules drop <n>` hits the line the user saw. */
  readonly n: number;
  readonly text: string;
  /** null: the rule holds in every project. */
  readonly project: string | null;
  /** Ids of the notes behind the line. */
  readonly from: readonly number[];
}

export interface RulePage {
  readonly version: 1;
  /** Time of the newest message in a finished part; null before the first. */
  readonly readTo: string | null;
  /** A note id is never used again. */
  readonly nextId: number;
  readonly notes: readonly Note[];
  /** null until the first join; `joinedTo` is `readTo` at that join. */
  readonly page: null | {
    readonly builtAt: string;
    readonly joinedTo: string | null;
    readonly lines: readonly Line[];
  };
  readonly dropped: readonly { readonly text: string; readonly at: string }[];
}
