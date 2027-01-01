// The audit groups: the audit list, and the maintenance that prunes it, deletes automatically and
// repairs quality.
import type { AuditOp } from '../../records/audit-ops.js';
import type { KeysetPosition } from '../../util/keyset.js';
import { DEFAULT_LIST_LIMIT, MAX_AUDIT_LIMIT } from '../../util/limits.js';
import type { AuditEvent } from './types.js';
import type { RepairProtection } from '../../memory/memory-audit.js';
import type { MethodEffects } from './effects.js';

/** The rows an audit list reads for `limit`: one past the cap, since GET /v1/audit reads a row
 * ahead to tell whether another page exists. */
export const auditRowsRead = (limit: number | undefined): number =>
  Math.max(1, Math.min(limit ?? DEFAULT_LIST_LIMIT, MAX_AUDIT_LIMIT + 1));

/** The read behind the audit list. It writes no audit row. */
export interface AuditLog {
  /** One tenant's rows newest first, by ts then id descending, narrowed by `op`, by `since` (ts
   * at or after it), by `actor` (only the rows that actor wrote) and by `targetId` (only the rows
   * about that id); `limit` reads
   * auditRowsRead rows, and `after` resumes below a (ts, id) position, which need not name a row. */
  listAuditEvents(query: QueryAuditOptions): Promise<AuditEvent[]>;
}

/** What each AuditLog method does to the store; every adapter honours it. */
export const AUDIT_LOG_EFFECTS = {
  listAuditEvents: 'read',
} as const satisfies MethodEffects<AuditLog>;

export interface QueryAuditOptions {
  tenantId: string;
  op?: AuditOp;
  since?: string;
  limit?: number;
  /** Resume below a (ts, id) position; `key` is a ts. The position need not name a row this
   * read can see, since a prune can delete it between two pages and an admin cursor can carry any
   * position. A store compares (ts, id) and never looks the row up. */
  after?: KeysetPosition;
  /** Only the rows this actor wrote, matched exactly. A store must honour it: a member's audit read relies on it. */
  actor?: string;
  /** Only the rows about this memory, matched exactly. A store that ignores it can miss an old row past its page. */
  targetId?: string;
}

export type { RepairProtection };

/** The reads and writes behind the memory-quality audit, its repair and audit-log retention. */
export interface AuditMaintenance {
  /** The ids among `ids` that a typed object row names, in any tenant; an automatic pass never
   * deletes one. */
  objectBackedAmong(ids: readonly string[]): Promise<Set<string>>;
  /** Deletes each removal's row with its own forget row, leaving a pinned, raw, kept or
   * object-backing row and one staysForReview keeps; resolves to the ids deleted. The facts read
   * out of a row that repeats `twinId` then name that row as their source, and that row takes over
   * the higher count of each outcome mark and the tags a person or a tool gave. */
  deleteAutomatically(
    removals: readonly {
      readonly id: string;
      readonly reason: string;
      readonly twinId?: string;
    }[],
    actor: string,
  ): Promise<string[]>;
  /** Holds each live row that deleteAutomatically deletes, one record each, but not a person's own
   * row, a row with a review record or a row a review decision made; resolves to the ids held. A dry
   * run writes nothing and resolves to the ids it would hold. */
  holdAutomatically?(
    removals: readonly { readonly id: string; readonly reason: string }[],
    how: { readonly actor: string; readonly dryRun: boolean },
  ): Promise<string[]>;
  /** Counts (dryRun) or deletes the tenant's audit rows before `cutoff`, then appends one
   * audit_prune row; resolves to the count. */
  pruneAuditRows(prune: AuditPrune): Promise<number>;
  /** A preview, or with `apply` the moves of certain defects to dormant storage behind a backup;
   * a row `repairKeeps(row, backsObject, protect)` names is kept, checked inside the repair's
   * write. */
  repairQuality(
    tenantId: string,
    apply: boolean,
    protect: RepairProtection,
  ): Promise<QualityRepairResult>;
  /** repairQuality applied once per store; null once it ran there. */
  repairQualityOnce(
    tenantId: string,
    protect: RepairProtection,
  ): Promise<QualityRepairResult | null>;
}

/** What each AuditMaintenance method does to the store; every adapter honours it. */
export const AUDIT_MAINTENANCE_EFFECTS = {
  objectBackedAmong: 'read',
  deleteAutomatically: 'write',
  holdAutomatically: 'write',
  pruneAuditRows: 'write',
  repairQuality: 'write',
  repairQualityOnce: 'write',
} as const satisfies MethodEffects<AuditMaintenance>;

export interface AuditPrune {
  tenantId: string;
  /** ISO time; rows with `ts` before it go. */
  cutoff: string;
  actor: string;
  olderThanDays: number;
  /** Count the rows and delete nothing. */
  dryRun: boolean;
}

/**
 * One tenant's plan; `supported` is false, with `blockers` naming each gap, when the schema cannot
 * be changed safely.
 */
export interface QualityRepairResult {
  readonly root: string;
  readonly schema: number;
  readonly supported: boolean;
  readonly blockers: readonly string[];
  readonly total: number;
  readonly issues: readonly QualityRepairIssue[];
  readonly appliedIds: readonly string[];
  readonly backup: string | null;
  readonly warnings: readonly string[];
}

/** One automatic row with a defect. `set-aside` moves to dormant storage on apply, `review` is
 * listed only, `protected` is kept. */
export interface QualityRepairIssue {
  readonly id: string;
  readonly reason: string;
  readonly disposition: 'set-aside' | 'review' | 'protected';
  readonly protection?: string;
}
