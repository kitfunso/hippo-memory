// What a guard gets to look at: the work of one turn.

export interface TurnFile {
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
