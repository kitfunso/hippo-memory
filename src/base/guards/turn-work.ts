// What a guard gets to look at: the work of one turn.

export interface TurnFile {
  /** Full in the turn reader's result; from the top of its repo in what a guard gets. */
  readonly path: string;
  readonly status: 'A' | 'M' | 'D';
  readonly added: readonly string[];
  readonly removed: readonly string[];
  /** `before` and `after` are null when there is none (new, deleted) or it is not known (large). */
  readonly before: string | null;
  readonly after: string | null;
}

export interface TurnWork {
  /** What the user typed in this turn; '' when a program started it. */
  readonly user: string;
  readonly files: readonly TurnFile[];
  readonly commands: readonly string[];
  /** The commit messages. */
  readonly commits: readonly string[];
  readonly reply: string;
}
