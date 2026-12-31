import { isJsonObject, type JsonObject, type JsonValue } from '../../util/json.js';
import type { MemoryEntry } from '../../memory/entry.js';
import type { ScopeReader } from '../../scope/recall-scope.js';
import type { MemoryWire } from '../../memory/memory-wire.js';
import type { DormantReason } from './consolidation.js';

export interface RemovalAsk {
  readonly project: string;
  readonly reader: ScopeReader;
  readonly dryRun: boolean;
  readonly copyBackup?: CopyBackup;
  /** Takes these copies, which the store at `of` shared, in place of the project's own notes. */
  readonly copies?: {
    readonly of: string;
    readonly ids: readonly string[];
    /** The project's name in this store. */
    readonly name: string;
  };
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
  readonly copyBackup?: CopyBackup;
} & (
  | { readonly state: 'none' }
  | { readonly state: 'stays'; readonly stays: StayingNotes }
  | {
      readonly state: 'takes';
      readonly backup?: string;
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

export interface CopyBackup {
  readonly run: string;
  readonly sha256: string;
  /** What this step wrote, so the caller can take it back when the next step fails. */
  readonly file?: RemovedProject;
}

export type SavedNote = MemoryWire &
  (
    | {
        readonly faded?: false;
        readonly updated_at: string;
        readonly duplicate_hash: number | null;
      }
    | {
        readonly faded: true;
        readonly reason: DormantReason;
        readonly dormant_at: string;
        readonly dormant_strength: number;
      }
  );

export interface RemovedProject {
  readonly hippo: 'removed-project';
  readonly version: 1;
  readonly run: string;
  readonly project: string;
  readonly savedAt: string;
  readonly store: string;
  readonly tenant: string;
  readonly notes: readonly SavedNote[];
  readonly copies: readonly SavedNote[];
}

export const UNPROVEN_REMOVAL =
  'This store has no record of that removal, or the file was changed since. Nothing was changed.';

/** Check the header here. Each store checks the exact saved rows against its log before use. */
export function isRemovalFile(value: JsonValue | undefined): value is JsonObject & RemovedProject {
  return (
    isJsonObject(value) &&
    value.hippo === 'removed-project' &&
    value.version === 1 &&
    typeof value.run === 'string' &&
    value.run === value.savedAt &&
    typeof value.store === 'string' &&
    typeof value.tenant === 'string' &&
    typeof value.project === 'string' &&
    Array.isArray(value.notes) &&
    Array.isArray(value.copies)
  );
}

export interface PutBackAsk {
  readonly file: RemovedProject;
  readonly part: 'notes' | 'copies';
  readonly reader: ScopeReader;
  readonly dryRun: boolean;
  /** `PutBack.rejected` of the project's own store: a copy of such a text stays out. */
  readonly rejected?: readonly string[];
  /** Ids of the file's rows that name a person forgotten since: they stay out, with what was made from them. */
  readonly named?: readonly string[];
  /** `PutBack.stayOut` of the project's own store. */
  readonly stayOut?: readonly string[];
}

export interface PutBack {
  readonly restored: number;
  readonly skipped: number;
  readonly already: number;
  /** Rows with a rejected text, or made from one, in the order in which each can be taken out. */
  readonly holding: readonly { readonly id: string; readonly faded: boolean }[];
  /** Digests of the texts rejected since the removal, and of the file's rows that hold one. */
  readonly rejected: readonly string[];
  /** Ids in either part of the file that must not come back. */
  readonly stayOut: readonly string[];
}
