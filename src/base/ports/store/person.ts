// The optional group that forgets a person: the search for them, the delete and the undo.
import type { Change, UndoResult } from './undo.js';

/** What the caller asks for: the person's names, and the ids (`user:<id>`) to match in id columns. */
export interface PersonQuery {
  readonly names: readonly string[];
  readonly ids: readonly string[];
  /** Notes that stay, though they name the person. */
  readonly keep?: readonly string[];
  /** Notes that go though nothing in them names the person: the shared copies. */
  readonly alsoGo?: readonly string[];
  /** What a person saw before the yes; a delete that would take or change more does nothing. */
  readonly listed?: Pick<PersonFound, 'goes' | 'hits'>;
}

/** What happens to a hit: the name is cut, JSON strings are masked, a given id is replaced, the
 * row goes, or it is not changed. */
export type PlaceAction = 'name' | 'json' | 'id' | 'row' | 'stays';

/** One column of one row that names the person, but no column of a kept note; `id` is the row's key
 * without its tenant, or for a typed reason in the log the id of the note it retired. */
export interface PersonHit {
  readonly table: string;
  readonly column: string;
  readonly id: string;
  readonly action: PlaceAction;
}

/** A note that goes, with what a screen shows and what a shared copy of it is known by. */
export interface PersonNote {
  readonly id: string;
  readonly content: string;
  readonly leadIn: string | null;
  readonly created: string;
  readonly source: string;
  readonly tags: readonly string[];
  /** True when hippo made it from the others, or it goes with them. */
  readonly made: boolean;
}

export interface PersonFound {
  readonly hits: readonly PersonHit[];
  /** Every note a delete takes, live or faded. */
  readonly goes: readonly string[];
  /** The same notes with their texts. */
  readonly rows: readonly PersonNote[];
  /** Keys of a given id that work now. */
  readonly keys: number;
  /** Merged notes that lose one or more of their source texts. */
  readonly mergedIds: readonly string[];
  /** Notes that stay, though they would go, because a record stands on them. */
  readonly recorded: readonly string[];
  /** Notes and records that hold one word of a name and not the name; none is taken. */
  readonly oneWord: number;
  /** Rows in another person's personal scope that name the person: counted, never listed. */
  readonly personal: number;
  /** Notes in a given id's own personal scope: counted, never listed. */
  readonly personalOwn: number;
  /** True when a stop kept an earlier delete from writing the store's file anew. */
  readonly rewriteDue: boolean;
}

/** What one delete did in one store. */
export interface PersonRemoved {
  /** The notes that went, live and faded. */
  readonly removedIds: readonly string[];
  /** By table, the rows that stay and changed. */
  readonly changed: Readonly<Record<string, number>>;
  /** Keys of a given id that work no more. */
  readonly keys: number;
  /** False when the store's file still holds old bytes, which the next sleep cleans. */
  readonly rewritten: boolean;
}

/** What the clean-up of a store folder's text files asks of the store that owns it. */
export interface PersonFileStore {
  /** The ids of the rows the folder's database holds: the caller's, those of them in somebody's
   * personal scope, and other companies'; null for a folder with no database, which gets none. */
  rows(): {
    readonly mine: ReadonlySet<string>;
    readonly personal: ReadonlySet<string>;
    readonly others: ReadonlySet<string>;
    readonly alone: boolean;
  } | null;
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
  /** Deletes the notes that `find` lists and takes the names and ids out of what stays, in one
   * write; `undoPath` gets its undo file before the commit, and none when nothing changed. */
  remove(
    tenantId: string,
    query: PersonQuery,
    undoPath: string,
    actor: string,
  ): Promise<PersonRemoved>;
  /** Takes `changes` back in one write, last first, never over a value written since. */
  undo(
    tenantId: string,
    changes: readonly Change[],
    actor: string,
    deletedAt?: string,
  ): Promise<UndoResult>;
}
