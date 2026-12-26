// The Conflicts group's types: a conflict read with both members' columns, and the keyset page that
// carries them.
import type { KeysetPosition } from '../../util/keyset.js';
import type { TenantId } from '../../util/tenant.js';
import type { MemoryConflict } from '../../memory/conflict-wire.js';
import type { MethodEffects } from './effects.js';
import type { RemovedRows } from './entry-writes.js';

export type { MemoryConflict };

/** The columns of one member that the api's reach, liveness and project rules read. */
export interface ConflictMember {
  readonly scope: string | null;
  readonly kind: string;
  readonly supersededBy: string | null;
  readonly originProject: string | null;
}

/** A conflict and its two members from one read; a member is null only on an every-tenant read
 * whose row is gone. */
export interface ConflictRow {
  readonly conflict: MemoryConflict;
  readonly a: ConflictMember | null;
  readonly b: ConflictMember | null;
}

/** Every status a memory conflict row may hold. */
export const CONFLICT_STATUSES = ['open', 'resolved'] as const;

/** One of `CONFLICT_STATUSES`. */
export type ConflictStatus = (typeof CONFLICT_STATUSES)[number];

export interface ConflictListQuery {
  /** ALL_TENANTS is host admin, which the api checks. */
  readonly tenantId: TenantId;
  /** Open, resolved, or '*' for every status. */
  readonly status: string;
  readonly limit: number;
  /** Resume after this (updatedAt, id) position; the list runs newest change first. */
  readonly after?: KeysetPosition;
}

export interface ConflictRowPage {
  readonly rows: readonly ConflictRow[];
  /** The position the next page starts after, or null when this page was the last. */
  readonly next: KeysetPosition | null;
}

/** One member of a conflict, with the scope the api read and decided on. */
export interface ConflictSide {
  readonly id: string;
  readonly scope: string | null;
}

/** The domain's decision, applied as given: `weaken` scales the half-life by `halfLifeFactor`,
 * never under `minHalfLifeDays`; `reject` also tombstones the value and sweeps its rows. Both take
 * only rows `ownScopeTouches(ownScope, scope)` admits. */
export type LoserFate =
  | { readonly kind: 'weaken'; readonly halfLifeFactor: number; readonly minHalfLifeDays: number }
  | { readonly kind: 'remove'; readonly ownScope?: string | null }
  | { readonly kind: 'reject'; readonly ownScope: string | null };

export interface ConflictResolution {
  readonly conflictId: number;
  readonly keep: ConflictSide;
  readonly loser: ConflictSide;
  readonly fate: LoserFate;
  /** Named on the audit row, the tombstone and a raw loser's archive row. */
  readonly actor: string;
  /** Kept on the tombstone and a raw loser's archive row. */
  readonly reason: string;
  /** Core's clock, as `toISOString` gives it: the conflict's updatedAt and a rejected loser's
   * tombstone time. */
  readonly at: string;
}

export interface Conflicts {
  /** One page, newest change first, each conflict with both members' columns from the same read. */
  list(query: ConflictListQuery): Promise<ConflictRowPage>;
  /** Conflict `conflictId`, any status, when both its members are in the tenant; else null. */
  get(tenantId: string, conflictId: number): Promise<ConflictRow | null>;
  /** Writes what the api decided, in one transaction, while the conflict is still open and each
   * side still holds the scope in `resolution`; false, with nothing written, otherwise. */
  resolve(tenantId: string, resolution: ConflictResolution): Promise<boolean>;
  /** `resolve` that answers the rows that went, or null where `resolve` answers false. */
  resolveNaming?(tenantId: string, resolution: ConflictResolution): Promise<RemovedRows | null>;
}

/** What each Conflicts method does to the store; every adapter honours it. */
export const CONFLICTS_EFFECTS = {
  list: 'read',
  get: 'read',
  resolve: 'write',
  resolveNaming: 'write',
} as const satisfies MethodEffects<Conflicts>;
