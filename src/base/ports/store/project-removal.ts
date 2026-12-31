import type { MemoryEntry } from '../../memory/entry.js';
import type { ScopeReader } from '../../scope/recall-scope.js';
import type { Change } from './undo.js';

export type RemovalAsk = {
  readonly project: string;
  readonly reader: ScopeReader;
  /** Takes these copies, which the store at `of` shared, in place of the project's own notes. */
  readonly copies?: {
    readonly of: string;
    readonly ids: readonly string[];
    /** The project's name in this store. */
    readonly name: string;
  };
} & (
  | { readonly dryRun: true }
  /** `undoPath` is the undo file, written before the commit; its folder names the run. */
  | { readonly dryRun: false; readonly undoPath: string }
);

/** The changes of one removal to take back; `look` says what would come back and changes nothing. */
export interface UndoRemovalAsk {
  readonly run: string;
  readonly project: string;
  readonly changes: readonly Change[];
  readonly deletedAt?: string;
  readonly look: boolean;
}

/** Notes that stay, by reason: a decision or another record stands on it, or it is not the caller's
 * to change. */
export interface StayingNotes {
  readonly record: number;
  readonly reader: number;
}

/** What a removal of notes leaves in the store under the project's name. */
export interface NotTaken {
  readonly sessions: number;
  readonly handoffs: number;
  readonly snapshots: number;
  readonly failures: number;
  readonly compactions: number;
  /** By table, the records that stand on a note that stays. */
  readonly records: Readonly<Record<string, number>>;
}

export type Removal = {
  /** The store's folder, which the copies part of a run names. */
  readonly store: string;
} & (
  | { readonly state: 'none' }
  | { readonly state: 'stays'; readonly stays: StayingNotes }
  | {
      readonly state: 'takes';
      /** Every row that goes, for the search for its copies. */
      readonly rows: readonly MemoryEntry[];
      readonly faded: number;
      readonly raw: number;
      readonly made: number;
      readonly imported: number;
      /** Records that lose their link to a note hippo made. */
      readonly unlinked: number;
      /** The tenant's finished compaction records whose text goes, as with `hippo forget`. */
      readonly emptied: number;
      readonly stays: StayingNotes;
      /** Live rows still under the project's name, whatever wrote them. */
      readonly left: number;
      readonly notTaken: NotTaken;
    }
);
