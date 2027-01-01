// The store work of one sleep, kept apart from port.ts: reads and writes only, each one call on the
// store. What to decay, merge, promote, rebuild and expire is decided in src/domain/consolidate.
import type { MemoryEntry } from '../../memory/entry.js';
import type { PhysicsParticle } from '../../rank/physics.js';
import type { HalfLifeOutcome } from '../../memory/half-life-plan.js';
import type { AppendAuditOptions, EntryCursor, EntryPage } from './types.js';
import type { RejectedValueRow } from './rejections.js';
import type { SessionEvent } from './sessions.js';
import type { MethodEffects } from './effects.js';

export type {
  HalfLifeChange,
  HalfLifeMove,
  HalfLifeOutcome,
  HalfLifeRow,
  HalfLifeRows,
  ObjectLink,
} from '../../memory/half-life-plan.js';

/** What sleep reads and writes on hippo.db, every tenant at once. */
export interface Consolidation {
  /** A sleep's opening upkeep, each write its own transaction as before: the half-life move to
   * base `to` (nothing under dryRun), then the full-text re-sync (only counted under dryRun);
   * then the reads its passes start from. */
  begin(to: number, opts: SleepBegin): Promise<SleepStart>;
  /** Up to `page.limit` memory ids of every tenant, by created then id, after `page.after`. */
  entryIdsPage(page: {
    readonly limit: number;
    readonly after?: EntryCursor;
  }): Promise<EntryIdPage>;
  /** The tenant's tombstones among `digests`, in their order, in one read however many are
   * asked. */
  rejected(tenantId: string, digests: readonly string[]): Promise<RejectedValueRow[]>;
  /** The memory id of every stored physics particle, in load order. */
  particleIds(): Promise<string[]>;
  /** Up to `page.limit` memories that have a stored particle, in recall order, after
   * `page.after`. */
  particlesByRecall(page: {
    readonly limit: number;
    readonly after?: RecallCursor;
  }): Promise<RecallPage>;
  /** Writes the particles over their stored state, as one batch. */
  saveParticles(particles: PhysicsParticle[]): Promise<void>;
  /** The `limit` dirty summaries changed last, each with its live children by created then id
   * (never one staysForReview keeps), and whether more were waiting. With `at`, a summary held
   * past it is skipped and counted in `held`; an adapter that ignores `at` stores no hold unless
   * it has `noteRebuildFailures`. */
  dirtySummaries(limit: number, at?: string): Promise<DirtySummaries>;
  /** Stores one pass's counted rebuild failures in one write; an item lands only while the stored
   * count equals its `priorFailures`. Optional: a store without it keeps no holds and sleep sends
   * every dirty summary as before. */
  noteRebuildFailures?(
    failed: ReadonlyArray<{
      readonly id: string;
      readonly tenantId: string;
      readonly priorFailures: number;
      readonly failures: number;
      /** The ISO time the summary is next sent to the model; null while it is not held. */
      readonly retryAfter: string | null;
    }>,
  ): Promise<void>;
  /** Up to `page.limit` empty extraction marks by source id, after the id `page.after`, and the id
   * to continue after (null on the last page). A mark says extraction found nothing in that
   * text of the source. Optional: a store without it keeps no marks and sleep offers every
   * source as before. */
  emptyExtractions?(page: { readonly limit: number; readonly after?: string }): Promise<{
    readonly marks: ReadonlyArray<{
      readonly id: string;
      /** The hash of the source text the model found nothing in. */
      readonly digest: string;
      /** The ISO time of that call. */
      readonly at: string;
    }>;
    readonly next: string | null;
  }>;
  /** Stores `mark` and drops the marks of the ids in `clear`, in one write; a mark lands only for
   * a source that is live (neither archived nor superseded), and the marks of sources that are
   * gone or no longer live are dropped with it. Optional, as `emptyExtractions` is. */
  noteEmptyExtractions?(note: {
    readonly mark: ReadonlyArray<{
      readonly id: string;
      readonly digest: string;
      readonly at: string;
    }>;
    readonly clear: readonly string[];
  }): Promise<void>;
  /** The mark of one small-model sleep step, or null before its first run. Optional: a store
   * without this, `sortedPairs` or `noteSortedPairs` sorts no pairs. */
  smallModelMark?(step: string): Promise<SmallModelMark | null>;
  /** Up to `page.limit` sorted pairs of every tenant whose two notes are both live, after the
   * cursor `page.after`, and the cursor to continue after (null on the last page). */
  sortedPairs?(page: { readonly limit: number; readonly after?: string }): Promise<{
    readonly pairs: readonly SortedPair[];
    readonly next: string | null;
  }>;
  /** The tenant's live typed rules that a newer live typed rule of the same project replaced, by the
   * sorted pairs. Optional: without it no rule is left out of a context. */
  replacedRules?(
    tenantId: string,
  ): Promise<ReadonlyArray<Pick<MemoryEntry, 'id' | 'content' | 'originProject'>>>;
  /** Stores the pairs and the step's mark and drops the pairs that lost a note to a removal, an
   * archive or a replacement, all in one write, also when `pairs` is empty. */
  noteSortedPairs?(note: {
    readonly step: string;
    readonly mark: SmallModelMark;
    readonly pairs: readonly SortedPair[];
  }): Promise<void>;
  /** Up to `page.limit` of the L2 topic summaries with no L3 profile above them, oldest first,
   * after `page.after`. */
  unprofiledTopicSummaries(page: {
    readonly limit: number;
    readonly after?: EntryCursor;
  }): Promise<EntryPage>;
  /** Lands `settle` on a summary that is still dirty, with its audit rows, in one transaction.
   * New content a tombstone names is kept out, with a refusal row, and the rest still lands. */
  settleSummary(settle: SummarySettle): Promise<SummarySettled>;
  /** The sleep's chunked writes under its own lock wait: the flush, each component whole, in
   * transactions of about `holdMs` with a gap for other writers between them; then the dormant
   * expiry in the same way. */
  commit(commit: SleepCommit): Promise<SleepCommitted>;
  /** Replaces the detected conflicts, appends the run row and adds one to the sleep count, each
   * its own write. Returns how many conflicts it opened, or nothing from a store that does not
   * count them; sleep then reports every pair it found. */
  recordSleep(record: SleepRecord): Promise<number | void>;
  /** Appends each row as its own write; a failed row is logged and counted, and the failures
   * returned as a count. */
  auditEachRow(events: readonly AppendAuditOptions[]): Promise<number>;
  /** The current distilled memories that may share a text with another, and the order partitions
   * first appear in. */
  duplicateCandidates(): Promise<DuplicateCandidates>;
  /** Tenants with pending graph work, each with its highest pending queue id. */
  dirtyGraphTenants(): Promise<{ tenantId: string; maxPendingId: number }[]>;
  /** Marks the tenant's pending graph work up to `maxId` processed; returns how many rows it
   * marked. */
  markGraphDrained(tenantId: string, maxId: number): Promise<number>;
  /** Merges the search indexes, so no removed row's words are left in them; returns how many writes
   * it took. Sleep and each removal a person asks for end with it. The store's file can still hold a
   * piece of a removed row: `rewriteFile` writes it anew when a removal, or an older hippo, left it
   * so. With `small`, a removal's own, it throws when the file is too large for that or stays as it
   * was, with the reason for the person. */
  mergeSearchIndex?(opts?: { readonly rewriteFile?: boolean | 'small' }): Promise<number>;
  /** Takes the right to run a sleep on this store; `held` says another sleep has it and since
   * when. One holder at a time across processes, and a holder that dies frees it. Optional: a
   * store without it runs its sleeps unguarded. */
  claimSleep?(): Promise<SleepClaim>;
  /** Gives back a claim this store took; a claim not taken, or already given back, is a no-op. */
  releaseSleep?(): Promise<void>;
}

/** How two notes can stand to each other. */
export const PAIR_LABELS = ['REPLACED', 'BOTH', 'CLASH', 'SAME', 'UNKNOWN'] as const;

export type PairLabel = (typeof PAIR_LABELS)[number];

/** What a model said about two notes, by their ids; no words of either. */
export interface SortedPair {
  readonly older: string;
  readonly newer: string;
  readonly label: PairLabel;
  /** The ISO time of that call. */
  readonly at: string;
}

/** The last note a step is done with, and the sleeps in a row that failed there. */
export interface SmallModelMark {
  readonly created: string;
  readonly id: string;
  readonly failures: number;
}

/** The answer to `claimSleep`: `since` is the ISO time the holder took it. */
export type SleepClaim =
  | { readonly kind: 'taken' }
  | { readonly kind: 'held'; readonly since: string };

/** What each Consolidation method does to the store; every adapter honours it. */
export const CONSOLIDATION_EFFECTS = {
  begin: 'write',
  entryIdsPage: 'read',
  rejected: 'read',
  particleIds: 'read',
  particlesByRecall: 'read',
  saveParticles: 'write',
  dirtySummaries: 'read',
  noteRebuildFailures: 'write',
  emptyExtractions: 'read',
  noteEmptyExtractions: 'write',
  smallModelMark: 'read',
  sortedPairs: 'read',
  replacedRules: 'read',
  noteSortedPairs: 'write',
  unprofiledTopicSummaries: 'read',
  settleSummary: 'write',
  commit: 'write',
  recordSleep: 'write',
  auditEachRow: 'write',
  duplicateCandidates: 'read',
  dirtyGraphTenants: 'read',
  markGraphDrained: 'write',
  mergeSearchIndex: 'write',
  claimSleep: 'write',
  releaseSleep: 'write',
} as const satisfies MethodEffects<Consolidation>;

export interface SleepBegin {
  readonly dryRun: boolean;
  /** Who the half-life move's audit rows name. */
  readonly actor: string;
  /** The tenant whose sessions completed at or after `sinceMs` with no trace yet are read;
   * unset, none are. */
  readonly traces?: { readonly tenantId: string; readonly sinceMs: number };
}

export interface SleepStart {
  /** The base the half-lives were on. */
  readonly from: number;
  /** Null when no move was due. */
  readonly outcome: HalfLifeOutcome | null;
  /** The full-text index's counts when they drifted from `memories`, else null. */
  readonly fts: { readonly memories: number; readonly fts: number } | null;
  /** The stored sleep count, 0 when none was recorded. */
  readonly sleepCount: number;
  /** The newest 20 run times, newest first. */
  readonly recentRuns: readonly string[];
  /** The sessions `traces` asked for, each with its newest events. */
  readonly sessions: readonly UntracedSession[];
}

/** A completed session with no trace yet and its newest TRACE_EVENT_ROWS events, oldest first. */
export interface UntracedSession {
  readonly sessionId: string;
  readonly events: readonly SessionEvent[];
}

/** Where a page in recall order starts: after this row. Recall order is last recalled first,
 * then the row stored last first, so `rowid` breaks ties. */
export interface RecallCursor {
  readonly lastRetrieved: string;
  readonly rowid: number;
}

export interface RecalledMemory {
  readonly id: string;
  readonly lastRetrieved: string;
}

export interface RecallPage {
  readonly memories: RecalledMemory[];
  readonly next: RecallCursor | null;
}

/** EntryPage with only each row's id. */
export interface EntryIdPage {
  readonly ids: string[];
  readonly next: EntryCursor | null;
}

export interface DirtySummaries {
  readonly summaries: ReadonlyArray<{
    readonly summary: MemoryEntry;
    readonly children: MemoryEntry[];
    /** The rebuild failures in a row stored for it; 0 when none, and unset by a store that keeps
     * none. */
    readonly failures?: number;
  }>;
  readonly more: boolean;
  /** Dirty summaries skipped because their hold had not ended at `at`; unset when `at` was not
   * given or the store keeps no holds. */
  readonly held?: number;
}

/** The fields one dirty summary settles to; its dirty mark is cleared with them. */
export interface SummarySettle {
  readonly id: string;
  readonly tenantId: string;
  /** Who a refusal row names. */
  readonly actor: string;
  /** The rebuilt fields; unset, only the dirty mark is cleared. */
  readonly fields?: {
    /** New content; the store stamps the rebuild time and adds one to the rebuild count with it. */
    readonly content?: { readonly text: string; readonly rebuiltAt: string };
    readonly descendantCount: number;
    readonly earliestAt: string | null;
    readonly latestAt: string | null;
  };
  /** Appended in order when the row changes, after a refusal row. */
  readonly audit: readonly AppendAuditOptions[];
}

/** `changed` when this call's write hit the row; `refused` when a tombstone kept the new content
 * out. */
export interface SummarySettled {
  readonly changed: boolean;
  readonly refused: boolean;
}

export interface SleepCommit {
  /** The flush, null for none; `snapshot` holds each changed row as sleep loaded it, a Map so it
   * crosses threads. */
  readonly flush: {
    readonly components: readonly FlushComponent[];
    readonly snapshot: ReadonlyMap<string, MemoryEntry>;
  } | null;
  /** Dormant rows moved before this ISO time are deleted for good, or only counted under dryRun;
   * null keeps them. */
  readonly expireBefore: string | null;
  readonly dryRun: boolean;
  /** How long one transaction may hold the write lock; zero commits one component per
   * transaction. */
  readonly holdMs: number;
}

export interface SleepCommitted {
  /** The ids the flush removed from active memory. */
  readonly removedIds: string[];
  /** Dormant memories expired, or that would be under dryRun. */
  readonly expired: number;
}

export interface SleepRecord {
  readonly conflicts: DetectedConflict[];
  /** The run's ISO time: the conflicts' detected time and the run row's. */
  readonly at: string;
  readonly decayed: number;
  readonly merged: number;
  readonly removed: number;
}

export type DetectedConflict = {
  memoryAId: string;
  memoryBId: string;
  reason: string;
  score: number;
};

/** Ops that must commit in one transaction, so a flush split across several never lands part of
 * one. */
export interface FlushComponent {
  /** Decay's new strengths, each set on the row as it stands at commit; they go before `writes`. */
  refreshes: readonly StrengthRefresh[];
  writes: readonly MemoryEntry[];
  deletes: readonly string[];
  dormant: readonly DormantMove[];
}

/** A stored strength decay recomputed; a row gone by the flush is skipped. */
export interface StrengthRefresh {
  id: string;
  strength: number;
}

/** One memory that sleep is moving out of active memory into the dormant store. */
export interface DormantMove {
  /** The memory as it stood when it faded; restored verbatim apart from its recall clock. */
  entry: MemoryEntry;
  /** Live strength at the moment it went dormant (below the decay threshold). */
  strength: number;
  reason: DormantReason;
  /** ISO time of the sleep that made it dormant. */
  dormantAt: string;
}

/** Why a memory went dormant: sleep's decay pass, an imported agent memory whose note was
 * deleted, `hippo projects repair` splitting a two-project merge, or `hippo audit repair`
 * setting aside an automatic memory with a certain defect. */
export type DormantReason = 'decay' | 'source-deleted' | 'project-repair' | 'quality-repair';

/** Each row as the caller loaded it, by id; a `ReadonlyMap` fits. */
export type LoadedRows = Pick<ReadonlyMap<string, MemoryEntry>, 'get'>;

/** Current distilled rows (no raw row, no superseded one) whose text, with all spacing taken
 * out, another such row also has, by created then id; and each (tenant, scope, origin) of every
 * such row in the order it first appears by created then id, so a dedupe over only these rows
 * orders its partitions as a read of every row does. */
export interface DuplicateCandidates {
  rows: MemoryEntry[];
  firstSeen: Array<{ tenantId: string; scope: string | null; originProject: string | null }>;
}
