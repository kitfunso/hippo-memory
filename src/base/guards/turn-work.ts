// What a guard gets to look at: the work of one turn.

export interface TurnFile {
  /** Full in the turn reader's result; from the top of its repo in what a guard gets. */
  readonly path: string;
  readonly status: 'A' | 'M' | 'D';
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly before: string | null;
  readonly after: string | null;
}

export interface TurnWork {
  readonly files: readonly TurnFile[];
  readonly commands: readonly string[];
  /** The commit messages. */
  readonly commits: readonly string[];
  readonly reply: string;
}
