import type { ScopeReader } from '../../scope/recall-scope.js';
import type { MemoryEntry } from '../../memory/entry.js';
import type { HeldText } from './types.js';
import type { MethodEffects } from './effects.js';

export interface EntryWrite {
  readonly entry: MemoryEntry;
  readonly actor: string;
}

/** Who acts on which of a tenant's rows: a row `readerReaches` refuses the caller is out of
 * reach, as recall would not show it, and forget, archive, supersede and pin also refuse a row
 * `readerMayChange` refuses. */
export interface EntryTarget extends Omit<ScopeReader, 'role'> {
  /** Absent reads as a member key with no grants (see `targetReader`). */
  readonly role?: ScopeReader['role'];
  readonly tenantId: string;
  readonly actor: string;
}

export interface OutcomeWrite extends EntryTarget {
  readonly ids: readonly string[];
  readonly good: boolean;
}

export interface SupersedeWrite extends EntryTarget {
  readonly oldId: string;
  readonly successor: MemoryEntry;
  /** Only an explicit supersede can be undone. */
  readonly byPerson?: true;
}

/** A row and the row that supersedes it. */
export interface RowSwap {
  readonly id: string;
  readonly newId: string;
}

/** Supersedes the rows `pick` names among the tenant's live rows that may hold one of `texts`
 * word for word. */
export interface CopySwap {
  readonly tenantId: string;
  readonly actor: string;
  readonly texts: readonly string[];
  readonly pick: (rows: readonly MemoryEntry[]) => readonly RowSwap[];
}

export interface EntryRemoval extends EntryTarget {
  readonly id: string;
}

/** Set when no person asked for the removal: a fact or merged row that a person pinned or put into
 * own words (`isPersonsRow`) stays. */
export interface UnaskedRemoval {
  readonly unasked?: boolean;
}

/** Set on the removal of the row that a person named: its words then leave marks, so no chat saves
 * them again. What hippo removes beside it carries no flag and leaves none. */
export interface NamedRemoval {
  readonly named?: true;
}

export interface RawArchive extends EntryRemoval, UnaskedRemoval, NamedRemoval {
  readonly reason: string;
}

/** A forget, or with a `reason` a raw row's archive. */
export interface RowRemovalWrite extends EntryRemoval, UnaskedRemoval, NamedRemoval {
  readonly reason?: string;
}

export interface RemovedAlongside {
  /** Set for an archive. */
  readonly archivedAt?: string;
  /** Each merged row and fact that went with the row, as it stood, live or dormant. */
  readonly alongside: readonly MemoryEntry[];
  /** The facts and merged rows an `unasked` removal left. */
  readonly keptRows?: readonly MemoryEntry[];
  /** Set when the `named` row left marks. A store that does not know the flag never sets it. */
  readonly marked?: true;
}

/** A sleep's close of one older note on a small model's word; the texts are the ones it was asked
 * about. */
export interface NoteClose {
  readonly tenantId: string;
  readonly actor: string;
  readonly oldId: string;
  readonly newId: string;
  readonly oldText: string;
  readonly newText: string;
  /** Gets each merged row the close rewrites, whose shared copies must go too. */
  readonly alongside?: MemoryEntry[];
}

/** One explicit replacement, sleep merge or small-model close taken back without reviving rejected
 * text. */
export interface UndoneReplacement {
  readonly kind: 'replacement' | 'merge' | 'close';
  /** The replaced row, or the merge's sources that are still here. */
  readonly oldIds: readonly string[];
  readonly newId: string;
  /** The new row as it stood, or null when it was gone before. */
  readonly removed: MemoryEntry | null;
  /** The replaced row, for a replacement. */
  readonly restored?: MemoryEntry;
  /** The merged rows and facts that went with it. */
  readonly alongside: readonly MemoryEntry[];
}

/** The rows a removal took, as they stood: `whole` held the text itself, `alongside` are the merged
 * rows and facts. */
export interface RemovedRows {
  readonly whole: readonly MemoryEntry[];
  readonly alongside: readonly MemoryEntry[];
  /** Set when the row that a person named left marks. */
  readonly marked?: true;
}

export interface PinWrite extends EntryRemoval {
  readonly pinned: boolean;
}

/** The memory-row writes behind remember, outcome, pin, supersede, archive and forget. Each
 * writes its audit rows in the write's own transaction, a child row's change marks its level 2
 * or 3 summary parent dirty (one summary_marked_dirty row on the flip), and the schema's rules
 * hold. */
export interface EntryWrites {
  /** Upserts the row, its full-text row and one remember row ({kind, scope}) in the entry's
   * tenant; an undefined origin_project takes the store's fallback. An id another tenant holds
   * rejects with ConflictError. Content the tenant tombstoned rejects with RejectedValueError;
   * one reject_refusal row follows the rollback, best effort. */
  writeEntry(write: EntryWrite): Promise<void>;
  /** Per id in order, a row of the tenant within reach gets `entryAfterOutcome` (rewrite as
   * writeEntry does) and one outcome row ({good}); other ids skipped. Each read holds the row's
   * lock to commit, so a concurrent supersede is not undone. Resolves to the ids applied,
   * repeats kept. */
  applyOutcome(outcome: OutcomeWrite): Promise<string[]>;
  /** Rewrites the row as writeEntry does plus one pin row ({pinned}); refuses a row as forget
   * does. */
  setPinned(pin: PinWrite): Promise<MemoryEntry>;
  /** Sets the old row's superseded_by if the caller may change it and it is not yet superseded
   * (both checked in the transaction), else rejects as forget does or with ConflictError. Then
   * writes the successor as writeEntry does and one supersede row ({newId}), all or nothing. */
  supersede(write: SupersedeWrite): Promise<void>;
  /** Moves a raw row to raw_archive (metadata only, no content), deletes it and its full-text
   * row and writes one archive_raw row ({reason}); resolves to the archived_at written. Refuses
   * a row as forget does, and any other kind with BadRequestError. */
  archiveRaw(archive: RawArchive): Promise<string>;
  /** Deletes the row and its full-text row and writes one forget row; a raw row rejects, being
   * append-only. In the write's transaction a row is refused as `assertWriteRight` refuses it:
   * NotFoundError or a 403 ForbiddenError. Archive and forget then add one to the store-wide
   * forgotten counter, best effort. The same transaction undoes each sleep merge that holds the
   * text (`undoMerges`), deletes each fact with `extractedFrom` the row, live or dormant, with an
   * edit a person made of it, one forget row each, and clears `dagParentId`, that column alone, on every row under the
   * deleted one, live or dormant; every other path that deletes a row clears it too. A merged row or
   * fact that `ownScopeTouches` refuses to the caller stays as it is, and no reply names it. For a
   * git lesson or a session trace it also rejects the text, so hippo does not learn it again. */
  forget(removal: EntryRemoval): Promise<void>;
  /** `forget`, or `archiveRaw` with a `reason`, that also answers the rows that went alongside. A
   * store without it removes them and the reply names none. The marks of a `named` row commit with
   * its delete, or neither does. */
  remove?(removal: RowRemovalWrite): Promise<RemovedAlongside>;
  /** Undoes one explicit replacement, sleep merge or close atomically, hiding inaccessible rows as
   * missing. */
  undoReplacement?(target: EntryRemoval): Promise<UndoneReplacement>;
  /** Sets the old note's superseded_by and writes one supersede row ({newId, by, facts}), all or
   * nothing; false when a text changed, the pair may not close or was closed once before. */
  closeOldNote?(close: NoteClose): Promise<boolean>;
}

/** What each EntryWrites method does to the store; every adapter honours it. */
export const ENTRY_WRITES_EFFECTS = {
  writeEntry: 'write',
  applyOutcome: 'write',
  setPinned: 'write',
  supersede: 'write',
  archiveRaw: 'write',
  forget: 'write',
  remove: 'write',
  undoReplacement: 'write',
  closeOldNote: 'write',
} as const satisfies MethodEffects<EntryWrites>;

/** The reads and writes behind git auto-learn's batch. */
export interface LessonWrites {
  /** Content, source and origin of the tenant's rows that may hold one of `texts`, as
   * `captures.textsHolding` reads them, among the rows a team member or `ownScope`'s owner may
   * touch. */
  textsHolding(
    tenantId: string,
    texts: readonly string[],
    ownScope: string | null,
  ): Promise<HeldText[]>;
  /** Contents of the tenant's team-visible rows tagged `tag`; with `origins`, only those
   * projects' and user-global; with `scope`, that restricted scope's rows too. */
  contentsWithTag(
    tenantId: string,
    tag: string,
    origins?: readonly string[],
    scope?: string | null,
  ): Promise<string[]>;
  /** Writes each entry in one transaction; a rejected value writes its refusal row and is
   * skipped. Resolves to the ids written. */
  writeSkippingRejected(entries: readonly MemoryEntry[], actor: string): Promise<string[]>;
  /** Rewrites each entry in one transaction, all or none. */
  writeTogether(entries: readonly MemoryEntry[]): Promise<void>;
}

/** What each LessonWrites method does to the store; every adapter honours it. */
export const LESSON_WRITES_EFFECTS = {
  textsHolding: 'read',
  contentsWithTag: 'read',
  writeSkippingRejected: 'write',
  writeTogether: 'write',
} as const satisfies MethodEffects<LessonWrites>;
