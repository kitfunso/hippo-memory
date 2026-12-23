// hippo.db's record of the restricted scopes each person was shown, and in which client window.
import {
  HOOK_DB_WAIT_MS,
  sessionOf,
  withWriteScope,
  type DatabaseSyncLike,
} from '../../../db/index.js';
import { raiseMinBinary } from '../../../db/meta.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { assertTenantId } from '../../../base/scope/tenant-id.js';
import { PRIVATE_READS_MIN_BINARY, WINDOW_READS_MIN_BINARY } from '../../../base/util/version.js';
import type { Sessions } from '../../../base/ports/store/sessions.js';
import { handleNow, handleStamp } from '../runtime/handle-clock.js';

// `owner` holds the person, or a longer key under them; a session's and the known keys keep a window id in `scope`.
const windowKeys = (owner: string): string => `${owner}\nwindow\n`;
const windowKeysEnd = (owner: string): string => `${owner}\nwindow\v`;
const sessionKey = (owner: string, sessionId: string): string => `${owner}\nsession\n${sessionId}`;
const knownKey = (owner: string): string => `${owner}\nwindows`;

/** The scopes `owner` read since the session started, in no window, the named one or the session's (in
 * any, when it has none); every scope on record when the session is not theirs. */
const READ_IN_SESSION = `
  SELECT DISTINCT scope FROM private_reads
   WHERE tenant_id = :tenant AND owner >= :owner AND owner < :windowEnd
     AND (owner = :owner OR owner = :named
       OR owner IN (SELECT :window || scope FROM private_reads WHERE tenant_id = :tenant AND owner = :session)
       OR (owner >= :window AND owner < :windowEnd
         AND NOT EXISTS (SELECT 1 FROM private_reads WHERE tenant_id = :tenant AND owner = :session)))
     AND last_read_at >= COALESCE(
       (SELECT created_at FROM session_owners
         WHERE tenant_id = :tenant AND session_id = :sessionId AND owner_subject = :owner), '')
   ORDER BY scope`;

const READ_SINCE = `
  SELECT DISTINCT scope FROM private_reads
   WHERE tenant_id = :tenant AND owner >= :owner AND owner < :windowEnd
     AND (owner = :owner OR owner BETWEEN :from AND :to) AND last_read_at >= :since
   ORDER BY scope`;

/** The owner texts a read is filed under: each window it can be tied to, else the person's own. */
function filedUnder(
  db: DatabaseSyncLike,
  tenantId: string,
  owner: string,
  from: Parameters<NonNullable<Sessions['markPrivateReads']>>[3],
): string[] {
  if (from === undefined) return [owner];
  // SAFETY: both statements select one TEXT column, scope.
  const rows = (
    'window' in from
      ? cachedStatement(
          db,
          'SELECT scope FROM private_reads WHERE tenant_id = ? AND owner = ? AND scope = ?',
        ).all(tenantId, knownKey(owner), from.window)
      : cachedStatement(
          db,
          'SELECT scope FROM private_reads WHERE tenant_id = ? AND owner = ?',
        ).all(tenantId, sessionKey(owner, from.sessionId))
  ) as Array<{ scope: string }>;
  return rows.length === 0 ? [owner] : rows.map((row) => windowKeys(owner) + row.scope);
}

export function markPrivateReads(
  db: DatabaseSyncLike,
  ...[tenantId, owner, scopes, from]: Parameters<NonNullable<Sessions['markPrivateReads']>>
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
    const keys = filedUnder(db, tenantId, owner, from);
    for (const key of keys) for (const scope of scopes) upsert.run(tenantId, key, scope, now);
    // An older binary does not know these rules, so a record shuts it out in the same transaction.
    raiseMinBinary(db, keys[0] === owner ? PRIVATE_READS_MIN_BINARY : WINDOW_READS_MIN_BINARY);
  });
}

interface SessionWindow {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly owner: string;
  readonly window: string;
  /** Window records older than this are pruned in the write that adds a new one. */
  readonly retentionMs: number;
}

/** Records that `owner`'s session ran in `window`, which makes the window one a read can name. */
export function linkSessionWindow(
  db: DatabaseSyncLike,
  { tenantId, sessionId, owner, window, retentionMs }: SessionWindow,
): void {
  // The line feed separates the key parts, so an owner that holds one gets no window.
  if (owner.includes('\n')) return;
  const link = sessionKey(owner, sessionId);
  const known = knownKey(owner);
  // A later prompt in the same window is the common case, so it must not take the write lock.
  const held = cachedStatement(
    db,
    'SELECT COUNT(*) AS n FROM private_reads WHERE tenant_id = ? AND owner IN (?, ?) AND scope = ?',
  ).get(tenantId, link, known, window);
  if (held?.n === 2) return;
  withWriteScope(
    db,
    'link_session_window',
    () => {
      cachedStatement(
        db,
        'DELETE FROM private_reads WHERE instr(owner, char(10)) > 0 AND last_read_at < ?',
      ).run(new Date(handleNow(db).getTime() - retentionMs).toISOString());
      // A new session renews the known window, so the prune never drops a window still in use.
      const insert = cachedStatement(
        db,
        `INSERT INTO private_reads(tenant_id, owner, scope, last_read_at) VALUES (?, ?, ?, ?) ` +
          `ON CONFLICT(tenant_id, owner, scope) DO UPDATE SET last_read_at = excluded.last_read_at`,
      );
      const now = handleStamp(db);
      insert.run(tenantId, link, window, now);
      insert.run(tenantId, known, window, now);
      // An older binary would miss the reads filed under a window, so the first link shuts it out.
      raiseMinBinary(db, WINDOW_READS_MIN_BINARY);
    },
    { busyWaitMs: sessionOf(db)?.busyWaitMs ?? HOOK_DB_WAIT_MS },
  );
}

export function privateReadsOf(
  db: DatabaseSyncLike,
  ...[tenantId, owner, query]: Parameters<NonNullable<Sessions['privateReadsOf']>>
): string[] {
  assertTenantId('privateReadsOf', tenantId);
  const window = windowKeys(owner);
  const windowEnd = windowKeysEnd(owner);
  let rows: unknown[];
  // The key of the window the query names, if it names one.
  const one = query.window === undefined ? undefined : window + query.window;
  if ('sessionId' in query) {
    const { sessionId } = query;
    const session = sessionKey(owner, sessionId);
    const keys = { window, windowEnd, session, named: one ?? owner };
    const params = { tenant: tenantId, owner, sessionId, ...keys };
    rows = cachedStatement(db, READ_IN_SESSION).all(params);
  } else {
    // That key alone, or the range that holds each window's.
    const range = { from: one ?? window, to: one ?? windowEnd };
    const params = { tenant: tenantId, owner, windowEnd, since: query.since, ...range };
    rows = cachedStatement(db, READ_SINCE).all(params);
  }
  // SAFETY: both statements select one TEXT column, scope.
  return (rows as Array<{ scope: string }>).map((row) => row.scope);
}
