import type { KeysetPosition } from '../../util/keyset.js';
import type { MethodEffects } from './effects.js';
import type { RemovedRows } from './entry-writes.js';

/** How many records a quarantine list reads when its query sets no `limit`. */
export const QUARANTINE_LIST_LIMIT = 100;

/** Which of a tenant's quarantine records a list reads; `limit` is QUARANTINE_LIST_LIMIT when
 * unset. */
export interface QuarantineListQuery {
  readonly status: QuarantineStatus | 'all';
  readonly limit?: number;
  readonly after?: KeysetPosition;
}

/** A quarantine record and the whole content of the memory it holds; null once the tenant has no
 * such memory row. */
export interface QuarantinedMemory extends QuarantineRow {
  readonly content: string | null;
  /** The held memory's lead-in; absent when it has none, so a review sees text the flag may sit in. */
  readonly leadIn?: string;
  /** The held memory's tags, which say whether its text is untrusted. */
  readonly tags?: readonly string[];
}

/** Why a decision wrote nothing: the tenant holds no record for the id (another tenant's id
 * reads the same), or the record was decided before. */
export type QuarantineRefusal =
  | { readonly outcome: 'not_quarantined' }
  | { readonly outcome: 'already_decided'; readonly status: Exclude<QuarantineStatus, 'pending'> };

/** 'scope_moved': the memory row is gone from the tenant or no longer under the scope its
 * quarantine gave it. */
export type QuarantineApproval =
  | {
      readonly outcome: 'approved';
      /** The older text of a GitHub item that the approved edit replaced. */
      readonly removed?: RemovedRows;
    }
  | QuarantineRefusal
  | { readonly outcome: 'scope_moved' };

/** The rejected-value mark that a reject left on the held text, as `hippo reject` does, or why it left none. */
export type RejectedTextMark =
  | { readonly digest: string; readonly tenantId: string; readonly leadInOnly: boolean }
  | { readonly unmarked: 'merge' | 'promotion' | 'personal' | 'gone' | 'scoped' };

export type QuarantineRejection =
  | {
      readonly outcome: 'rejected';
      /** Absent from a store add-on that writes no mark. */
      readonly mark?: RejectedTextMark;
    }
  | QuarantineRefusal;

/** An edit's text, already screened, the lead-in and tags it was screened with, and the half-life a
 * new row starts from. */
export interface QuarantineEditInput {
  readonly content: string;
  readonly leadIn: string | null;
  readonly tags: readonly string[];
  readonly baseHalfLifeDays: number;
}

/** 'edited': the successor `newId` is live under the record's originalScope. 'deleted': the held
 * memory row is gone. 'superseded': a memory row `supersededBy` already replaced it. 'scope_moved':
 * it is no longer under its quarantine scope. */
export type QuarantineEditOutcome =
  | { readonly outcome: 'edited'; readonly newId: string }
  | QuarantineRefusal
  | { readonly outcome: 'deleted' }
  | { readonly outcome: 'superseded'; readonly supersededBy: string }
  | { readonly outcome: 'scope_moved' };

/** Why a merge refused the row it was to replace with the held one. */
export type MergeTargetRefusal =
  | 'missing'
  | 'same_id'
  | 'raw'
  | 'held'
  | 'superseded'
  | 'pinned'
  | 'kept'
  | 'backs_object'
  | 'other_reach';

/** 'merged': `newId` is live in place of the held row and `into`. A refusal about the held row
 * reads as an edit's does. */
export type QuarantineMergeOutcome =
  | { readonly outcome: 'merged'; readonly newId: string }
  | Exclude<QuarantineEditOutcome, { readonly outcome: 'edited' }>
  | {
      readonly outcome: 'into_refused';
      readonly why: MergeTargetRefusal;
      readonly supersededBy?: string;
    };

/**
 * The review queue behind the quarantine routes. A refusal is a resolved value, never a rejection,
 * and writes nothing; the exception is editQuarantined and mergeQuarantined, which reject with
 * RejectedValueError on a tombstoned text and write a reject_refusal row.
 */
export interface Quarantine {
  /** At most `limit` of the tenant's records, newest first (quarantinedAt as text in byte order,
   * then memoryId, both descending); `after` keeps only records below its pair. 'pending' leaves
   * out a record whose memory row is gone; every other status keeps it, with null content. No
   * audit row. */
  listQuarantined(tenantId: string, query: QuarantineListQuery): Promise<QuarantinedMemory[]>;
  /** Optional: one record of the tenant in any status, with its text, or null. No audit row. */
  readQuarantined?(tenantId: string, id: string): Promise<QuarantinedMemory | null>;
  /** In one transaction, all or none: restores the memory's originalScope if it is in the tenant
   * and still under `quarantine:private:...`; marks the record approved (decidedAt from the
   * store's clock, decidedBy `actor`); appends one quarantine_approve row ({originalScope}). */
  decideQuarantined(
    tenantId: string,
    id: string,
    decision: 'approve',
    actor: string,
  ): Promise<QuarantineApproval>;
  /** In one transaction, all or none: marks the record rejected (decidedAt/decidedBy as approve),
   * writes the rejected-value mark of the held text (`RejectedTextMark`; a mark that stands keeps its
   * reason) and appends one quarantine_reject row with its digest. The memory row is not touched, so
   * it stays under its quarantine scope and a record with no memory row can still be rejected. */
  decideQuarantined(
    tenantId: string,
    id: string,
    decision: 'reject',
    actor: string,
    /** A scope reviewer: a refusal counts for the whole company, so their reject leaves none. */
    scoped?: boolean,
  ): Promise<QuarantineRejection>;
  /** Optional: a store without it answers 501 for an edit. In one transaction, all or none, on a
   * pending record whose memory is in the tenant, under its quarantine scope and not superseded:
   * writes a successor under originalScope (parents [id], the held row's artifactRef) carrying
   * `edit.content`, and the `edit.leadIn` and `edit.tags` passed, not the held row's; supersedes the
   * held row by it; marks the record approved; appends the supersede, remember and one
   * quarantine_edit row ({originalScope, newId}), in that order. Refuses with 'deleted',
   * 'superseded' (carrying supersededBy) or 'scope_moved' in that case. A tombstoned text rejects
   * with RejectedValueError, rolls back and leaves one reject_refusal row. */
  editQuarantined?(
    tenantId: string,
    id: string,
    edit: QuarantineEditInput,
    actor: string,
  ): Promise<QuarantineEditOutcome>;
  /** Optional: a store without it answers 501 for a merge. As editQuarantined, but the successor
   * (parents [id] only, so sleep never cuts `into`'s text from it) supersedes both the held row and
   * `into`, keeps an owner the two share, and takes the held row's artifactRef, else `into`'s.
   * Appends supersede, supersede, remember and one quarantine_merge row ({originalScope, newId,
   * into}). 'into_refused' names why `into` cannot be replaced; a row outside the record's
   * originalScope or the held row's originProject is 'other_reach'. */
  mergeQuarantined?(
    tenantId: string,
    id: string,
    into: string,
    edit: QuarantineEditInput,
    actor: string,
  ): Promise<QuarantineMergeOutcome>;
}

/** What each Quarantine method does to the store; every adapter honours it. */
export const QUARANTINE_EFFECTS = {
  listQuarantined: 'read',
  readQuarantined: 'read',
  decideQuarantined: 'write',
  editQuarantined: 'write',
  mergeQuarantined: 'write',
} as const satisfies MethodEffects<Quarantine>;

/** `Quarantine` as an adapter writes it; the port's overloads pair each decision with its
 * answer. */
export interface QuarantineCalls {
  listQuarantined: Quarantine['listQuarantined'];
  readQuarantined: NonNullable<Quarantine['readQuarantined']>;
  decideQuarantined(
    tenantId: string,
    id: string,
    decision: 'approve' | 'reject',
    actor: string,
    scoped?: boolean,
  ): Promise<QuarantineApproval | QuarantineRejection>;
  editQuarantined: NonNullable<Quarantine['editQuarantined']>;
  mergeQuarantined: NonNullable<Quarantine['mergeQuarantined']>;
}

export interface QuarantineRow {
  tenantId: string;
  memoryId: string;
  originalScope: string | null;
  reason: string;
  status: QuarantineStatus;
  quarantinedAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
}

export type QuarantineStatus = 'pending' | 'approved' | 'rejected';
