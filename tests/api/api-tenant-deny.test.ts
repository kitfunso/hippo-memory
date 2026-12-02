import { describe, it, expect, beforeEach } from 'vitest';
import { openHippoDb, closeHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { remember, forget, rawArchive } from '../../src/api/index.js';
import { apiCtx } from '../_helpers/api-ctx.js';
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

  it('rawArchive refuses to archive a row that belongs to another tenant', async () => {
    // Tenant A creates a kind='raw' memory.
    const created = await remember(apiCtx(home, 'alpha', { subject: 'cli', role: 'admin' }), {
      content: 'raw-row-from-alpha tenant-deny canary',
      kind: 'raw',
    });

    // Tenant B (bravo) tries to archive it. Should fail with not-found.
    await expect(
      rawArchive(
        apiCtx(home, 'bravo', { subject: 'api_key:bravo-key', role: 'admin' }),
        created.id,
        'cross-tenant probe',
      ),
    ).rejects.toThrow(/memory not found/i);

    // Original row must still exist with its kind intact.
    const db = openHippoDb(home);
    try {
      const row = selectRow<{ tenant_id: string; kind: string }>(
        db,
        `SELECT tenant_id, kind FROM memories WHERE id = ?`,
        created.id,
      );
      expect(row!.tenant_id).toBe('alpha');
      expect(row!.kind).toBe('raw');
    } finally {
      closeHippoDb(db);
    }
  });

  it('forget refuses to delete a row that belongs to another tenant', async () => {
    // Tenant A creates a kind='distilled' memory.
    const created = await remember(apiCtx(home, 'alpha', { subject: 'cli', role: 'admin' }), {
      content: 'distilled-row-from-alpha tenant-deny canary',
      kind: 'distilled',
    });

    // Tenant B tries to forget it.
    await expect(
      forget(apiCtx(home, 'bravo', { subject: 'api_key:bravo-key', role: 'admin' }), created.id),
    ).rejects.toThrow(/memory not found/i);

    // Original row must still exist.
    const db = openHippoDb(home);
    try {
      const row = selectRow<{ tenant_id: string }>(db, `SELECT tenant_id FROM memories WHERE id = ?`, created.id);
      expect(row!.tenant_id).toBe('alpha');
    } finally {
      closeHippoDb(db);
    }
  });

  it('forget still works for the owning tenant', async () => {
    const created = await remember(apiCtx(home, 'alpha', { subject: 'cli', role: 'admin' }), {
      content: 'owning-tenant forget happy-path',
    });
    const result = await forget(apiCtx(home, 'alpha', { subject: 'cli', role: 'admin' }), created.id);
    expect(result.ok).toBe(true);

    const db = openHippoDb(home);
    try {
      const row = selectRow<{ id?: string }>(db, `SELECT id FROM memories WHERE id = ?`, created.id);
      expect(row).toBeUndefined();
    } finally {
      closeHippoDb(db);
    }
  });

  it('denies cross-tenant rawArchive and forget across arbitrary distinct tenants without side effects', async () => {
    const tenantPairs: readonly (readonly [string, string])[] = [
      ['alpha', 'bravo'],
      ['bravo', 'charlie'],
      ['charlie', 'default'],
      ['default', 'alpha'],
    ];
    const kinds: readonly ('raw' | 'distilled')[] = ['raw', 'distilled'];
    const roles: readonly ('admin' | 'member')[] = ['admin', 'member'];
    const gen = both(pick(tenantPairs), both(pick(kinds), pick(roles)));
    let seq = 0;

    await forAll(123, 12, gen, async ([[ownerTenant, attackerTenant], [kind, role]]) => {
      const created = await remember(apiCtx(home, ownerTenant, { subject: 'cli', role: 'admin' }), {
        content: `tenant deny canary number ${seq++} for ${ownerTenant}`,
        kind,
      });
      const db = openHippoDb(home);
      let beforeCounts: [number, number, number];
      try {
        beforeCounts = [
          selectRow<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM memories')?.c ?? -1,
          selectRow<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM raw_archive')?.c ?? -1,
          selectRow<{ c: number }>(db, 'SELECT COUNT(*) AS c FROM audit_log')?.c ?? -1,
        ];
      } finally {
        closeHippoDb(db);
      }

      const attackerCtx = apiCtx(home, attackerTenant, { subject: `api_key:${attackerTenant}`, role });
      if (kind === 'raw') {
        await expect(rawArchive(attackerCtx, created.id, 'cross-tenant probe')).rejects.toThrow(
          /memory not found/i,
        );
      } else {
        await expect(forget(attackerCtx, created.id)).rejects.toThrow(/memory not found/i);
      }

      const checkDb = openHippoDb(home);
      try {
        const afterCounts: [number, number, number] = [
          selectRow<{ c: number }>(checkDb, 'SELECT COUNT(*) AS c FROM memories')?.c ?? -1,
          selectRow<{ c: number }>(checkDb, 'SELECT COUNT(*) AS c FROM raw_archive')?.c ?? -1,
          selectRow<{ c: number }>(checkDb, 'SELECT COUNT(*) AS c FROM audit_log')?.c ?? -1,
        ];
        expect(afterCounts).toEqual(beforeCounts);
        const row = selectRow<{ tenant_id: string; kind: string }>(
          checkDb,
          'SELECT tenant_id, kind FROM memories WHERE id = ?',
          created.id,
        );
        expect(row).toEqual({ tenant_id: ownerTenant, kind });
      } finally {
        closeHippoDb(checkDb);
      }
    });
  });
});
