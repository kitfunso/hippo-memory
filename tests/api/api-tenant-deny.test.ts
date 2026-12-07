import { describe, it, expect, beforeEach } from 'vitest';
import { openHippoDb, closeHippoDb, RequestStores, type DatabaseSyncLike } from '../../src/db/index.js';
import { remember, forget, rawArchive, NotFoundError, type Actor } from '../../src/api/index.js';
import { memoryNotFoundText } from '../../src/base/errors/api-errors.js';
import { apiCtx, onSession } from '../_helpers/api-ctx.js';
import { makeRoot } from '../_helpers/make-root.js';
import { both, forAll, pick } from '../_helpers/property.js';

function selectRow<T>(db: DatabaseSyncLike, sql: string, ...params: unknown[]): T | undefined {
  // SAFETY: T is pinned by each call site to the exact column list of the
  // SQL SELECT text passed in; the driver's .get() (src/db/index.ts
  // DatabaseSyncLike, backed by node:sqlite) returns `unknown` and
  // `undefined` when no row matches, so this is the single place that
  // establishes the row contract for every caller in this file.
  return db.prepare(sql).get(...params) as T | undefined;
}

// Regression: rawArchive and forget previously looked up the target row by
// id alone, with no tenant filter. A valid Bearer for tenant A could
// archive or delete tenant B's row by guessing or leaking the id. Both
// paths now pre-check tenant_id and throw a not-found error on mismatch
// (same shape as the missing-row error, no info leak).

describe('api tenant deny - rawArchive and forget', () => {
  let home: string;

  beforeEach(() => {
    home = makeRoot('tenant-deny');
  });

  it('denies cross-tenant rawArchive and forget across arbitrary distinct tenants without side effects', async () => {
    const OWNER = 'person-7';
    const GRANT = 'slack:private:C9';
    const tenantPairs: readonly (readonly [string, string])[] = [
      ['alpha', 'bravo'],
      ['bravo', 'charlie'],
      ['charlie', 'default'],
      ['default', 'alpha'],
    ];
    const kinds: readonly ('raw' | 'distilled')[] = ['raw', 'distilled'];
    const scopes: readonly (string | undefined)[] = [undefined, GRANT];
    const callers: readonly Pick<Actor, 'role' | 'owner' | 'scopes'>[] = [
      { role: 'admin' },
      { role: 'member' },
      { role: 'member', owner: OWNER },
      { role: 'member', owner: OWNER, scopes: [GRANT] },
      { role: 'admin', owner: OWNER, scopes: [GRANT] },
    ];
    const gen = both(pick(tenantPairs), both(pick(kinds), both(pick(scopes), pick(callers))));
    const snapshot = (root: string, id: string): string => {
      const db = openHippoDb(root);
      try {
        return JSON.stringify([
          selectRow<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM memories')?.c,
          selectRow<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM raw_archive')?.c,
          selectRow<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM audit_log')?.c,
          selectRow<{ tenant_id: string; kind: string; scope: string | null; owner: string | null }>(
            db,
            'SELECT tenant_id, kind, scope, owner FROM memories WHERE id = ?',
            id,
          ),
        ]);
      } finally {
        closeHippoDb(db);
      }
    };

    let seq = 0;
    const session = new RequestStores();
    try {
      await forAll(123, 24, gen, async ([[ownerTenant, attackerTenant], [kind, [scope, caller]]]) => {
        const ownerCtx = onSession(apiCtx(home, ownerTenant, { subject: 'cli', role: 'admin' }), session);
        const attackerCtx = onSession(
          apiCtx(home, attackerTenant, { subject: `api_key:${attackerTenant}`, ...caller }),
          session,
        );
        const created = await remember(ownerCtx, {
          content: `tenant deny canary ${seq++} for ${ownerTenant}`,
          kind,
          owner: OWNER,
          scope,
        });
        const before = snapshot(home, created.id);
        const refused = await (
          kind === 'raw' ? rawArchive(attackerCtx, created.id, 'cross-tenant probe') : forget(attackerCtx, created.id)
        ).then(
          () => false,
          (thrown: Error) => thrown instanceof NotFoundError && thrown.message === memoryNotFoundText(created.id),
        );
        const after = snapshot(home, created.id);
        const outcome =
          refused && before !== '' && after === before ? 'not found, no change' : 'changed or wrong error';
        expect(outcome).toBe('not found, no change');
      });
    } finally {
      session.close();
    }
  });
});
