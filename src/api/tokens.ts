// Token-use and failure reports.

import { rethrowIfStoreBlocked } from '../base/util/store-blocked.js';
import { rethrowIfRequestExpired } from '../base/errors/http-errors.js';
import type { TokenSummary, TokenSurface } from '../base/ports/store/ledger.js';
import type { FailureSummary } from '../base/ports/store/rejections.js';
import { errorMessage, log, errorFields } from '../base/util/log.js';
import { readOnlyOf, type Context, type ContextWith } from './types.js';
import { DAY_MS } from '../base/util/time.js';
import { DEFAULT_REPORT_WINDOW_DAYS } from '../base/util/limits.js';

/** Records memory text handed to an agent in the token ledger. */
export async function recordTokens(
  ctx: Context,
  surface: TokenSurface,
  use: { items: number; tokens: number; sessionId?: string | null },
): Promise<void> {
  if (readOnlyOf(ctx)) return;
  try {
    await ctx.store.recordTokens({
      tenantId: ctx.tenantId,
      sessionId: use.sessionId ?? null,
      surface,
      event: 'inject',
      items: use.items,
      tokens: use.tokens,
    });
  } catch (err) {
    rethrowIfStoreBlocked(err);
    rethrowIfRequestExpired(err);
    log.warnThenDebug(
      'api-token-ledger',
      `token ledger write failed; the reply is unaffected: ${errorMessage(err)}`,
      errorFields(err),
    );
  }
}

export { DEFAULT_REPORT_WINDOW_DAYS };

/** Token ledger totals for the tenant over the last `days` days (default 30): tokens sent,
 * skipped as unchanged and re-read, per surface, with session counts and mean tokens per
 * session. */
export function tokenSummary(
  ctx: ContextWith<'reports'>,
  opts: { days?: number } = {},
): Promise<TokenSummary> {
  return ctx.store.reports.tokenUse(ctx.tenantId, reportWindowStart(opts.days, ctx.infra.clock()));
}

/** Failed tool calls by outcome, and repeats across sessions, over the last `days` days (default
 * 30). */
export function failureSummary(
  ctx: ContextWith<'reports'>,
  opts: { days?: number } = {},
): Promise<FailureSummary> {
  return ctx.store.reports.failures(ctx.tenantId, reportWindowStart(opts.days, ctx.infra.clock()));
}

function reportWindowStart(days: number | undefined, now: Date): string {
  const span =
    days !== undefined && Number.isFinite(days) && days > 0 ? days : DEFAULT_REPORT_WINDOW_DAYS;
  return new Date(now.getTime() - span * DAY_MS).toISOString();
}
