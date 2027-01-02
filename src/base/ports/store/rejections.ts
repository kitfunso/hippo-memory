import type { MethodEffects } from './effects.js';
import type { RemovedRows } from './entry-writes.js';
import type { MemoryEntry } from '../../memory/entry.js';
// What a store refuses or fails to keep: the rejection tombstones every write guard reads, and the
// failure log.

export interface RejectionCheck {
  readonly tenantId: string;
  readonly entryId: string;
  readonly content: string;
  readonly leadIn?: string | null;
}

/** One text that a chat save is about to store. */
export interface ForgottenCheck {
  readonly row: Pick<MemoryEntry, 'content'> &
    Partial<Pick<MemoryEntry, 'leadIn' | 'scope' | 'originProject'>>;
  /** Every name of the project that the text was said in. */
  readonly projectNames: readonly string[];
  /** When it was said, or when its chat began; unset counts as before every delete. */
  readonly saidAt?: string;
  /** Asks only about the names of deleted people, for a text that is no note. */
  readonly onlyNames?: true;
}

export interface Rejections {
  /** The tombstone commits first; then one short transaction removes every row in reach holding
   * the text, with one reject_value row. */
  apply(rejection: Rejection): Promise<AppliedRejection>;
  /** Lifts the tenant's one tombstone `digestPrefix` names, with its unreject_value row; none or
   * two write nothing. */
  lift(tenantId: string, digestPrefix: string, actor: string): Promise<LiftedRejection>;
  list(tenantId: string): Promise<RejectedValueRow[]>;
  /** Whether a write guard would refuse each check, in order; writes nothing, so a dry run
   * counts what a run skips. */
  refusedAmong(checks: readonly RejectionCheck[]): Promise<boolean[]>;
  /** Whether each text holds the words of a note that a person deleted after it was said, in its own
   * place; a chat save leaves such a text out. A store without it keeps no such marks. */
  forgottenAmong?(tenantId: string, checks: readonly ForgottenCheck[]): Promise<boolean[]>;
}

/** What each Rejections method does to the store; every adapter honours it. */
export const REJECTIONS_EFFECTS = {
  apply: 'write',
  lift: 'write',
  list: 'read',
  refusedAmong: 'read',
  forgottenAmong: 'read',
} as const satisfies MethodEffects<Rejections>;

export interface RejectedValueRow {
  tenantId: string;
  digest: string;
  reason: string | null;
  rejectedBy: string | null;
  rejectedAt: string;
  sourceMemoryId: string | null;
  normalizedChars: number | null;
}

/** The text, tenant and scope of the memory a rejection names. */
export interface RejectionSource {
  content: string;
  tenantId: string;
  scope: string | null;
}

/** One rejection as the store applies it, all data. A sleep-merged row holding the text goes, and
 * a successor carries those of its other texts that no live source holds (`undoMerges`). */
export interface Rejection {
  readonly tenantId: string;
  readonly actor: string;
  readonly reason: string;
  /** Reject this memory's current text: a row outside `tenantId` refuses as not found, a
   * personal one as a bad request, both before any write. Unset, `value` is the text. */
  readonly memoryId?: string;
  readonly value?: string;
  /** The caller's personal scope, the only personal rows the sweep removes; null leaves every
   * personal row. */
  readonly ownScope: string | null;
}

export interface AppliedRejection {
  digest: string;
  /** The rejected text: the stored row keeps only its digest, so no later read can return it. */
  content: string;
  /** Every row removed, live or dormant: each whose digest matched, duplicates included, and
   * each sleep-merged row holding the text, and each fact extracted from a removed row. */
  removedIds: string[];
  /** The removedIds of kind 'raw', archived instead of deleted. */
  removedRawIds: string[];
  /** The rows that carry a live merged row's other texts, when no live source holds them;
   * dormantSuccessorIds is the same for a dormant one. */
  successorIds: string[];
  dormantSuccessorIds: string[];
  removedRows?: RemovedRows;
  /** True when an id reject named a row with a lead-in: its tombstone refuses that lead-in only. */
  leadInOnly?: boolean;
}

export type LiftedRejection =
  | { status: 'ok'; digest: string; reason: string | null }
  | { status: 'not_found' }
  | { status: 'ambiguous'; candidates: RejectedValueRow[] };

// The FailureLog group, kept apart from port.ts: the row each tool failure writes, read back by
// request id so a retried send gets the first answer.
export interface FailureLog {
  /** Appends one row and answers its id. */
  record(event: FailureEvent): Promise<number>;
  /** The outcome logged under the request id, or null; an id another session logged rejects with
   * ConflictError. */
  requestOutcome(
    tenantId: string,
    requestId: string,
    sessionId: string,
  ): Promise<FailureOutcome | null>;
  settleOutcome(tenantId: string, requestId: string, outcome: FailureOutcome): Promise<void>;
}

/** What each FailureLog method does to the store; every adapter honours it. */
export const FAILURE_LOG_EFFECTS = {
  record: 'write',
  requestOutcome: 'read',
  settleOutcome: 'write',
} as const satisfies MethodEffects<FailureLog>;

/** One failed tool call, for `recordFailure`. Never the failure text: it can carry paths and
 * secrets. */
export interface FailureEvent {
  tenantId: string;
  /** Host session id from the hook payload; null when it had none. */
  sessionId?: string | null;
  tool?: string | null;
  outcome: FailureOutcome;
  /** The routine check that skipped it, for `skipped-routine`. */
  rule?: RoutineRule | null;
  /** Hash of the error text's signature, which tells a repeat; null when the payload had no
   * readable error. */
  sigHash?: string | null;
  /** Hash of the untruncated error plus the command's first two words, finer than `sigHash`. */
  detailHash?: string | null;
  /** A shared-store caller's owner and project; null on a local store. */
  ownerSubject?: string | null;
  originProject?: string | null;
  /** The client's queue record id, so a retried send finds the earlier row. */
  requestId?: string | null;
  /** Override the timestamp (tests). ISO string. */
  now?: string;
}

/** A capture-error outcome, or `store-failed`, which only a hippo that saved failures wrote. */
export type FailureOutcome = CaptureErrorOutcome | 'store-failed';

/** `stored` for an error kept in the log, else why it was skipped. Only a hippo that also saved
 * errors as memories wrote `duplicate` and `skipped-scope`. */
export type CaptureErrorOutcome =
  | 'stored'
  | 'duplicate'
  | 'skipped-interrupt'
  | 'skipped-routine'
  | 'skipped-invalid'
  | 'skipped-scope';

/** Which routine check skipped a failure; the log keeps it so declines can be told apart from
 * empty searches. */
export type RoutineRule = 'declined' | 'os-permission' | 'no-match' | 'search-tool' | 'quiet-exit';

/** Failure log totals over a window, for `summarizeFailures`. Counts only: a rate needs a
 * holdout arm. */
export interface FailureSummary {
  /** ISO start of the window (inclusive). */
  since: string;
  /** `skipped-scope` is optional: a store written before it leaves it out. */
  outcomes: Record<Exclude<FailureOutcome, 'skipped-scope'>, number> & { 'skipped-scope'?: number };
  total: number;
  /** Rated failures from sessions with an id: the failures a repeat is counted among. */
  rated: number;
  repeats: number;
  sessions: number;
  /** Of `rated`, the errors the log already held, also from the same session. A store written
   * before it leaves it out. */
  seenBefore?: number;
}
