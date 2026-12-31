import { reportAuditWriteFailure } from '../../base/records/audit-report.js';
import { rethrowIfRequestExpired } from '../../base/errors/http-errors.js';
import { rethrowIfStoreBlocked } from '../../base/util/store-blocked.js';
import { readOnlyOf, type Context } from '../types.js';

/** One `auth_list` row for one key listing: counts and flags only, never a key, a key id or a hash. */
export async function noteKeyListing(
  ctx: Context,
  metadata: { rows: number; active: boolean; allTenants?: true },
): Promise<void> {
  if (readOnlyOf(ctx)) return;
  try {
    await ctx.store.appendAuditEvents([
      { tenantId: ctx.tenantId, actor: ctx.actor.subject, op: 'auth_list', metadata },
    ]);
  } catch (err) {
    rethrowIfStoreBlocked(err);
    rethrowIfRequestExpired(err);
    // A held lock is not rethrown: the caller still gets the list it could read before.
    reportAuditWriteFailure('auth_list', err);
  }
}
