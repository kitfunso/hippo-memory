// The sleep cycle: decay, consolidation, dedupe, graph extraction and the other maintenance passes.

import type { AmbientState } from '../../base/memory/ambient.js';
import type { SleepContext } from '../types.js';
import type { SleepEvent } from './events.js';
import { runSleep } from './sleep-run.js';
import { oneSleepPerStore, refusedSleep } from './one-sleep.js';

/** Options for `sleep`, one consolidation cycle on a store with the sleep groups that returns
 * counts; unlike `hippo sleep` it skips the auto-learn step. */
export interface SleepOptions {
  /** Report what a sleep would change without applying it; sharing, the ambient summary and the
   * graph refresh are skipped. */
  dryRun?: boolean;
  /** Skip copying high-scoring memories to the global store under `HIPPO_HOME`. Default false,
   * so every tenant's memories are eligible; multi-tenant callers pass `true`. */
  noShare?: boolean;
  /** Write the store's file anew when a text was removed since the last time, so no piece of it is
   * left in there. It can hold the write lock for seconds, so leave it out of a hook. Default false. */
  rewriteFile?: boolean;
}

/** An older note a newer one closed this sleep. */
export interface ClosedOldNote {
  readonly oldId: string;
  readonly newId: string;
  readonly tenantId: string;
  /** Set for another tenant than the sleep's: taking it back needs `HIPPO_TENANT`. */
  readonly otherTenant?: true;
  /** Each note's first words, masked; absent for a restricted scope or another tenant. */
  readonly oldText?: string;
  readonly newText?: string;
}

export interface SleepResult {
  active: number;
  removed: number;
  /** Faded memories the decay pass moved to the dormant store instead of deleting (config
   * `dormant.enabled`); absent when 0. Per-invocation counter, like `removed`. */
  dormant?: number;
  /** Dormant memories deleted for good this sleep for outliving `dormant.retentionDays`; absent
   * when 0. Per-invocation counter, like `removed`. */
  dormantExpired?: number;
  mergedEpisodic: number;
  newSemantic: number;
  dryRun: boolean;
  deduped?: {
    removed: number;
    semDups: number;
    epiDups: number;
    crossDups: number;
  };
  audit?: { errorsRemoved: number; warningCount: number };
  /** Rows put in the review queue instead of being changed (config `review.enabled`); absent when
   * both are 0. */
  held?: { junk: number; merges: number };
  shared?: number;
  /** Memories the auto-share secret veto withheld: rows that passed every other gate but
   * `detectSecret`; absent when 0 or auto-share did not run. */
  secretSkipped?: number;
  /** Auto-share candidates the GLOBAL store's rejection tombstone refused (one must not abort
   * the batch); absent when 0 or auto-share did not run. */
  rejectedSkipped?: number;
  ambient?: AmbientState | null;
  /** Graph re-extraction totals across tenants rebuilt this sleep; absent when none was dirty or
   * under dryRun. Cross-tenant aggregate: one reason /v1/sleep stays loopback-only. */
  graph?: { tenants: number; entities: number; relations: number };
  /** Notes that got their missing search vector; `more` when the sleep stopped at its limit. */
  embedded?: { notes: number; more: boolean };
  /** Pairs of notes a small model sorted this sleep (config `smallModel.sortPairs`), a report only;
   * absent when it labelled none. */
  sortedPairs?: { replaced: number; clash: number; same: number };
  /** Older notes closed this sleep on a small model's word (config `smallModel.closeOldNote`), each
   * taken back with `hippo supersede --undo <oldId>`; absent when none. */
  closedOld?: ClosedOldNote[];
  /** What the sleep did, in order. */
  events?: SleepEvent[];
  /** Set when another sleep held the store's claim since that ISO time, so this one did nothing and
   * its 0 counts mean "nothing was done", not "the store is empty". */
  alreadyRunning?: { since: string };
}

/** Sleeps the WHOLE store, every tenant, so /v1/sleep stays loopback-only; never auto-deletes
 * pinned, raw, kept or object-backing rows. */
export async function sleepWholeStore(
  ctx: SleepContext,
  opts: SleepOptions = {},
): Promise<SleepResult> {
  return oneSleepPerStore(ctx.store, opts.dryRun === true, () => runSleep(ctx, opts), refusedSleep);
}
