import type { RerankStep } from '../../rank/search-types.js';
import type { OriginFilter, AppendAuditOptions } from './types.js';
import type { EntryTarget } from './entry-writes.js';
import type { MethodEffects } from './effects.js';

/** The arguments of `loadRecallSearchEntries` after the query, by name. */
export interface RecallSearchArgs {
  readonly limit: number;
  readonly tenantId: string;
  readonly requestedScope?: string;
  readonly explicitScopeMode: 'exact' | 'additive';
  readonly includeSuperseded: boolean;
  readonly originProjects?: OriginFilter;
  /** A store that filters by `originProjects` must leave public connector rows out when this is true. */
  readonly ownProjectOnly?: boolean;
  /** The caller's personal scope, which the default deny admits; undefined admits no personal
   * row. */
  readonly ownScope: string | undefined;
  /** Restricted scopes the default deny also admits under explicitScopeMode 'exact' with no
   * requestedScope: exact matches, never a personal scope (scopeGranted). A store that ignores it
   * admits none of them. */
  readonly grants?: readonly string[];
}

/** Everything one recall writes once its reply is decided, so a store writes it on one
 * connection. */
export interface RecallWrites {
  /** Insert or ignore on (memory_id, goal_id), so the first row wins, a duplicate inside this
   * batch included. First drop a row whose memory_id is in no memories row of this store,
   * whatever that row's tenant, as `localGoalRecallRows` does. */
  readonly goalLog: readonly GoalRecallLogRow[];
  /** In the order they happened. */
  readonly audit: readonly AppendAuditOptions[];
  readonly trace?: RecallTraceInput;
  /** Nothing when `recallBoostAblated`. Each id found, in `tenantId` when set, gets the
   * retrieval_count, last_retrieved, half_life_days and strength `markRetrieved` computes from
   * the row read before any update, so a repeated id moves once. */
  readonly strengthen?: { readonly ids: readonly string[]; readonly opts: StrengthenOptions };
}

/** One `goal_recall_log` row: a boosted local memory recalled while its goal was active. */
export interface GoalRecallLogRow {
  goalId: string;
  memoryId: string;
  tenantId: string;
  sessionId: string;
  recalledAt: string;
  score: number;
}

/** Input to `writeRecallTrace`. */
export interface RecallTraceInput {
  tenantId: string;
  sessionId?: string | null;
  /** The caller's Actor.subject, the id audit rows use; never a display name. */
  actor?: string | null;
  pipeline: 'api' | 'cli' | 'context' | 'mcp';
  /** Raw query text. NEVER persisted: only its sha256/16 hash + length are stored (GDPR Path A / audit convention,
   *  CLI). */
  query: string;
  /** True when the caller ran with explain/--why (per-result rerank steps may be present).
   * Defaults to false. */
  explainMode?: boolean;
  /** Results in returned rank order (index 0 = rank 1). */
  results: RecallTraceResultInput[];
}

/** One ranked result to persist alongside its trace row. */
interface RecallTraceResultInput {
  memoryId: string;
  score: number;
  /**
   * Per-stage rerank steps when the caller ran with explain/--why; omitted (or empty) persists
   * `rerank_json` as NULL.
   */
  rerankSteps?: RerankStep[];
}

/** The caller passes the eval-only recall-boost ablation switch, so the store never reads
 * experiment config itself. */
export interface StrengthenOptions {
  readonly tenantId: string;
  readonly recallBoostAblated: boolean;
}

/** A recall's writes when the store keeps it as its last one: `strengthen.ids` are the ids it
 * returned. */
export type LastRecallWrites = RecallWrites & Required<Pick<RecallWrites, 'strengthen'>>;

/** Whose last recall an outcome names, and where rows this store lacks may be. */
export interface LastRecallPick {
  /** This session's newest recall that returned rows; the store's last recall when it has none. */
  readonly sessionId?: string | undefined;
  readonly globalRoot?: string | undefined;
}

/** The last recall a store keeps, so a later outcome can name it, and the outcome linked to a
 * recall trace. */
export interface LastRecall {
  /** entryWrites.applyOutcome on the ids of the last recall, then a link from its trace to the
   * ids applied, read together so an outcome never pairs them with an older trace. Ids this
   * store lacks get the outcome under `pick.globalRoot`, as finishRecall strengthens them. */
  applyOutcomeToLast(target: EntryTarget, good: boolean, pick?: LastRecallPick): Promise<string[]>;
  /** finishRecall, then the ids this store lacks strengthened under `globalRoot`, then the ids
   * and their trace saved as the last recall in one write; resolves to the trace id, null when
   * none was asked or its write failed. */
  finishRecall(writes: LastRecallWrites, globalRoot: string | undefined): Promise<number | null>;
}

/** What each LastRecall method does to the store; every adapter honours it. */
export const LAST_RECALL_EFFECTS = {
  applyOutcomeToLast: 'write',
  finishRecall: 'write',
} as const satisfies MethodEffects<LastRecall>;
