// When a write starts a background sleep and what that sleep runs; api remember and the
// session-close hook share it.

import { wallMs } from '../../base/util/deadline.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { rethrowIfRequestExpired } from '../../base/errors/http-errors.js';
import type { HippoConfig } from '../../base/config/config.js';
import { logPhaseFailures, type ConsolidationResult } from '../../domain/consolidate/run.js';
import { runConsolidation } from '../../domain/consolidate/sleep.js';
import { strengthOf, type Context, type ContextWith } from '../types.js';
import { withDetached } from '../detached.js';
import {
  oneSleepPerStore,
  refusedAutoSleep,
  sleepWasRefused,
  type AutoSleepRefused,
} from './one-sleep.js';

/**
 * Runs one auto-sleep consolidation of the folder its host was built for: the HTTP server passes
 * one that runs it off its event loop, in a child process; stdio passes one that runs it in its
 * own.
 */
export type AutoSleepRunner = () => Promise<void | AutoSleepRefused>;

// Long enough that a host skips the minutes another process spends on its sleep, short enough that
// the next due write after it ends is not left waiting.
const REFUSED_BACKOFF_MS = 60_000;

export interface AutoSleepDue {
  enabled: boolean;
  count: number;
  threshold: number;
  due: boolean;
}

/** Counts only when enabled: the count reads the store. */
export async function autoSleepDue(
  newSince: (tenantId: string, now: Date) => Promise<number>,
  tenantId: string,
  config: HippoConfig['autoSleep'],
  now: Date,
): Promise<AutoSleepDue> {
  const { enabled, threshold } = config;
  const count = enabled ? await newSince(tenantId, now) : 0;
  return { enabled, count, threshold, due: enabled && count >= threshold };
}

/**
 * Starts the root's auto-sleep once enough new memories have landed. Consolidation is host-wide, so
 * only the host tenant's writes start one, one per store at a time.
 */
export async function autoSleepAfterWrite(
  ctx: Pick<Context, 'tenantId' | 'config' | 'callers' | 'infra' | 'detached'>,
): Promise<void> {
  const host = ctx.callers?.autoSleep;
  const { tenantId, config } = ctx;
  if (host === undefined || !config.autoSleep.enabled || tenantId !== host.hostTenantId) return;
  if (host.latch.held || wallMs() < (host.latch.notBefore ?? 0)) return;
  // Held from the count on, so two writes landing together never both start a sleep.
  host.latch.held = true;
  let due = false;
  try {
    due = (await autoSleepDue(host.newSince, tenantId, config.autoSleep, ctx.infra.clock())).due;
  } catch (err) {
    rethrowIfRequestExpired(err);
    log.warn(
      `auto-sleep: counting new memories failed, so no sleep started: ${errorMessage(err)}`,
      errorFields(err),
    );
  } finally {
    if (!due) host.latch.held = false;
  }
  if (!due) return;
  // The root's keeper holds the sleep so its stores outlast it; a context with no keeper waits for
  // it. A failure is logged here once, with the tenant.
  const sleep = host
    .run()
    .then((outcome) => {
      if (sleepWasRefused(outcome)) {
        host.latch.notBefore = wallMs() + REFUSED_BACKOFF_MS;
      }
    })
    .catch((err) => {
      log.error(
        `auto-sleep consolidate failed (tenant ${tenantId}): ${errorMessage(err)}`,
        errorFields(err),
      );
    })
    .finally(() => {
      host.latch.held = false;
    });
  await withDetached(ctx, (detached) => detached.detach(sleep));
}

/** What one auto-sleep runs: the consolidation alone, its skipped passes logged by the process
 * that ran it. */
export async function autoSleepConsolidate(
  ctx: Pick<
    ContextWith<'consolidation' | 'learning' | 'lessonWrites' | 'auditMaintenance' | 'vectors'>,
    'store' | 'config' | 'tenantId' | 'infra'
  >,
): Promise<ConsolidationResult | AutoSleepRefused> {
  const { store, config, tenantId, infra } = ctx;
  const result = await oneSleepPerStore(
    store,
    false,
    () =>
      runConsolidation(store, {
        config,
        tenantId,
        llm: infra.llm,
        now: infra.clock(),
        strength: strengthOf(ctx),
      }),
    refusedAutoSleep,
  );
  if (sleepWasRefused(result)) {
    log.info(
      `auto-sleep: skipped, a sleep is already running (since ${result.alreadyRunning.since})`,
    );
    return result;
  }
  logPhaseFailures(result);
  return result;
}
