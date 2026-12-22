// hippo.db's record of the restricted scopes each person was shown.
import { withWriteScope, type DatabaseSyncLike } from '../../../db/index.js';
import { raiseMinBinary } from '../../../db/meta.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { assertTenantId } from '../../../base/scope/tenant-id.js';
import { PRIVATE_READS_MIN_BINARY } from '../../../base/util/version.js';
import type { Sessions } from '../../../base/ports/store/sessions.js';
import { handleStamp } from '../runtime/handle-clock.js';

/** The scopes `owner` read since the session started; every scope on record when the session is not theirs. */
const READ_IN_SESSION = `
  SELECT scope FROM private_reads
   WHERE tenant_id = ? AND owner = ?
     AND last_read_at >= COALESCE(
       (SELECT created_at FROM session_owners
         WHERE tenant_id = ? AND session_id = ? AND owner_subject = ?), '')
   ORDER BY scope`;

const READ_SINCE = `
  SELECT scope FROM private_reads
   WHERE tenant_id = ? AND owner = ? AND last_read_at >= ?
   ORDER BY scope`;

export function markPrivateReads(
  db: DatabaseSyncLike,
  ...[tenantId, owner, scopes]: Parameters<NonNullable<Sessions['markPrivateReads']>>
): void {
  assertTenantId('markPrivateReads', tenantId);
  if (scopes.length === 0) return;
  const now = handleStamp(db);
  withWriteScope(db, 'mark_private_reads', () => {
    const upsert = cachedStatement(
      db,
      `INSERT INTO private_reads(tenant_id, owner, scope, last_read_at) VALUES (?, ?, ?, ?) ` +
        `ON CONFLICT(tenant_id, owner, scope) DO UPDATE SET last_read_at = MAX(last_read_at, excluded.last_read_at)`,
    );
    for (const scope of scopes) upsert.run(tenantId, owner, scope, now);
    // An older binary does not know this rule, so a record shuts it out in the same transaction.
    raiseMinBinary(db, PRIVATE_READS_MIN_BINARY);
  });
}

export function privateReadsOf(
  db: DatabaseSyncLike,
  ...[tenantId, owner, window]: Parameters<NonNullable<Sessions['privateReadsOf']>>
): string[] {
  assertTenantId('privateReadsOf', tenantId);
  // SAFETY: both statements select one TEXT column, scope.
  const rows = (
    'sessionId' in window
      ? cachedStatement(db, READ_IN_SESSION).all(tenantId, owner, tenantId, window.sessionId, owner)
      : cachedStatement(db, READ_SINCE).all(tenantId, owner, window.since)
  ) as Array<{ scope: string }>;
  return rows.map((row) => row.scope);
}
