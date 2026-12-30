// What `hippo doctor` and `hippo support-bundle` read from hippo.db's own files: read-only, so a
// check never creates, migrates or locks the store it inspects.
import type { JsonObject } from '../../util/json.js';
import type { MethodEffects } from './effects.js';

export interface Diagnostics {
  /** Rejects when the store cannot be opened or its schema version read. */
  health(cutoffs: HealthCutoffs): Promise<StoreHealth>;
  /** Schema version, oldest allowed binary and row count of every table; never reads a memory
   * column. */
  inventory(): Promise<StoreInventory>;
}

/** What each Diagnostics method does to the store; every adapter honours it. */
export const DIAGNOSTICS_EFFECTS = {
  health: 'read',
  inventory: 'read',
} as const satisfies MethodEffects<Diagnostics>;

export interface CompactionCounts {
  total: number;
  summarised: number;
  started: number;
}

export interface TokenTally {
  injected: number;
  tokensSent: number;
  tokensReread: number;
}

/** One read's value, or the message of the error that stopped it, so a broken table never hides
 * the reads beside it. */
export type Attempt<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string };

/** ISO times the health reads count from. */
export interface HealthCutoffs {
  /** Token and failure rows at or after this count. */
  readonly since: string;
  /** A compaction unfinished since before this is stuck. */
  readonly stuckBefore: string;
  /** A started compaction older than this is past replaying. */
  readonly transcriptFloor: string;
}

export interface StoreHealth {
  readonly schemaVersion: number;
  /** The schema this binary reads and writes; a store above it needs a newer hippo. */
  readonly binarySchemaVersion: number;
  /** Null when the table is missing or unreadable. */
  readonly memories: number | null;
  readonly dormant: number | null;
  /** Null inside a read that worked means the store has no full-text index. */
  readonly fts: Attempt<{ memories: number; fts: number } | null>;
  readonly tokens: Attempt<TokenTally>;
  readonly failures: Attempt<number>;
  /** Undefined inside a read that worked means the store never slept. */
  readonly lastSleep: Attempt<string | undefined>;
  readonly compactions: Attempt<CompactionCounts>;
  /** superseded_by links on the versioned object tables that name a row of another tenant;
   * schema v67 refuses new ones, so any found were written before it. */
  readonly crossTenantSupersedes: Attempt<number>;
  /** The Slack channels an update closed that Slack has not answered for since, of every tenant. Left out by
   * a store that never closed one. */
  readonly slackClosures?: Attempt<readonly SlackClosure[]>;
}

/** A Slack channel the store closed, and how many rows it moved. */
export interface SlackClosure {
  readonly tenantId: string;
  readonly channel: string;
  readonly rows: number;
}

export interface StoreInventory {
  readonly schemaVersion: number;
  /** Oldest hippo binary the store allows, or null when it names none. */
  readonly minCompatibleBinary: string | null;
  /** Row count by table name; null for a table that cannot be counted. */
  readonly tables: JsonObject;
}

/** What GET /ready asks of a store. */
export interface Readiness {
  /** Resolves once one cheap read has answered; rejects with the store's own error when it
   * cannot. */
  ping(): Promise<void>;
}

/** What each Readiness method does to the store; every adapter honours it. */
export const READINESS_EFFECTS = {
  ping: 'read',
} as const satisfies MethodEffects<Readiness>;
