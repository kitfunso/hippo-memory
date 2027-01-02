// What a root keeps for the callers it serves. A server, the stdio host and a CLI process each
// build one and hand it down on the Context, so no module holds caller state and no test resets
// one.
import { RecentClients } from './recall/last-recalled.js';
import type { RecallSurface, RingBuffer } from './recall/session-rings.js';
import type { AutoSleepRunner } from './sleep/auto-sleep.js';
import type { StoreWith } from '../base/ports/store.js';

/** How a write starts a background sleep of one folder: the server runs it in its sleep queue's
 * child, stdio in its own process. Consolidation runs on hippo.db, so only a root whose store is
 * hippo.db holds one. */
export interface AutoSleepHost {
  readonly run: AutoSleepRunner;
  /** The tenant that owns the host: consolidation is host-wide, so only its writes start one. */
  readonly hostTenantId: string;
  /** The rows `tenantId` wrote since the store's last sleep, counted on the store of the call
   * that wrote, so a write's count opens no second connection. */
  readonly newSince: (tenantId: string, now: Date) => Promise<number>;
  /** `held` is set while a sleep is counted or run, so two writes landing together start one.
   * `notBefore` is the epoch ms before which no write retries, set after a sleep another process
   * made this host skip. */
  readonly latch: { held: boolean; notBefore?: number };
}

export type AutoSleepStart = Omit<AutoSleepHost, 'latch'>;

/** The count a host binds on a store that keeps the report reads. */
export function newRowsOn(store: StoreWith<'reports'>): AutoSleepHost['newSince'] {
  return (tenantId, now) => store.reports.createdSinceLastSleep(tenantId, now);
}

/** A host for one folder's auto-sleep, its latch free. */
export function autoSleepHost(start: AutoSleepStart): AutoSleepHost {
  return { ...start, latch: { held: false } };
}

/** What a sleep took out of active memory, or a dry run would take. */
export interface SleepTaken {
  /** Epoch ms. */
  readonly at: number;
  readonly ids: readonly string[];
  readonly copies: number;
  readonly junk: number;
}

/** One chat's clean-up. */
export interface CleanUp {
  /** Epoch ms until which this chat's recalls count no use. */
  readonly lookUntil: number;
  /** What its last dry run found, until a real sleep follows. */
  readonly dryRun?: SleepTaken;
}

export interface CallerState {
  /** Each surface's session rings, so a repeat on one surface is a first recall on another. */
  readonly rings: Readonly<Record<RecallSurface, Map<string, RingBuffer>>>;
  /** Each client's last shown ids, keyed by `Context.clientKey`, so its next outcome with no ids
   * lands on them. */
  readonly lastShown: Map<string, string[]>;
  /** Each chat that called hippo_sleep, by the key its surface makes. */
  readonly cleanUps: Map<string, CleanUp>;
  /** Absent where a write starts no sleep: the CLI, or a server started with `autoSleep: false`. */
  readonly autoSleep?: AutoSleepHost;
}

export function createCallerState(autoSleep?: AutoSleepStart): CallerState {
  return {
    rings: { cli: new Map(), mcp: new Map(), http: new Map() },
    lastShown: new RecentClients(),
    cleanUps: new RecentClients(),
    ...(autoSleep !== undefined && { autoSleep: autoSleepHost(autoSleep) }),
  };
}
