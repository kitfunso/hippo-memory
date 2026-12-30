// The optional group that forgets a person: the search for them, and the undo.
import type { Change, UndoResult } from './undo.js';

/** What the caller asks for: the person's names, and the ids (`user:<id>`) to match in id columns. */
export interface PersonQuery {
  readonly names: readonly string[];
  readonly ids: readonly string[];
  /** Notes that stay, though they name the person. */
  readonly keep?: readonly string[];
  /** Notes that go though nothing in them names the person: the shared copies. */
  readonly alsoGo?: readonly string[];
}

/** What happens to a hit: the name is cut, JSON strings are masked, a given id is replaced, the
 * row goes, or it is not changed. */
export type PlaceAction = 'name' | 'json' | 'id' | 'row' | 'stays';

/** One column of one row that names the person; `id` is the row's key without its tenant. */
export interface PersonHit {
  readonly table: string;
  readonly column: string;
  readonly id: string;
  readonly action: PlaceAction;
}

export interface PersonFound {
  readonly hits: readonly PersonHit[];
  /** Every note a delete takes, live or faded. */
  readonly goes: readonly string[];
  /** Merged notes that lose one or more of their source texts. */
  readonly mergedIds: readonly string[];
  /** Notes that stay, though they would go, because a record stands on them. */
  readonly recorded: readonly string[];
  /** Notes and records that hold one word of a name and not the name; none is taken. */
  readonly oneWord: number;
  /** Rows in a personal scope that name the person, and notes in a given id's own personal scope:
   * counted, never listed. */
  readonly personal: number;
}

/** What the clean-up of a store folder's text files asks of the store that owns it. */
export interface PersonFileStore {
  /** The ids of the rows the folder's database holds, the caller's and other companies'. */
  rows(): {
    readonly mine: ReadonlySet<string>;
    readonly others: ReadonlySet<string>;
    readonly alone: boolean;
  };
  /** Whether a backup database names the person, and whether it holds no other company. */
  backup(
    file: string,
    names: readonly string[],
  ): { readonly holds: boolean; readonly alone: boolean };
  /** Writes the files hippo derives from the database again, from the rows as they are now. */
  rewrite(): void;
}

export interface Person {
  /** Every place of `tenantId` that names the person; changes no row. Refuses a name of two
   * letters or fewer, and a kept note that holds the text of a note that goes. */
  find(tenantId: string, query: PersonQuery): Promise<PersonFound>;
  /** Takes `changes` back in one write, last first, never over a value written since. */
  undo(tenantId: string, changes: readonly Change[], actor: string): Promise<UndoResult>;
}
