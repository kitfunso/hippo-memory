import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authListAllTenants, authListRows } from '../../src/api/index.js';
import { auditWriteFailureCount } from '../../src/base/records/audit-report.js';
import { StoreBusyError } from '../../src/base/util/store-blocked.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { serve, type ServerHandle } from '../../src/server.js';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { makeRoot } from '../_helpers/make-root.js';

let home = '';

beforeEach(() => {
  home = makeRoot('key-listing-audit');
  vi.stubEnv('HIPPO_HOME', home);
  vi.stubEnv('HIPPO_TENANT', '');
});

afterEach(() => {
  vi.restoreAllMocks();
});

function mint(tenantId: string, role: 'admin' | 'member') {
  const db = openHippoDb(home);
  try {
    return createApiKey(db, { tenantId, role, label: `${tenantId}-${role}` });
  } finally {
    closeHippoDb(db);
  }
}

/** A key whose stored role is viewer; no command mints one, and the server reads the column. */
function mintViewer(tenantId: string) {
  const key = mint(tenantId, 'member');
  const db = openHippoDb(home);
  try {
    db.prepare(`UPDATE api_keys SET role = 'viewer' WHERE key_id = ?`).run(key.keyId);
    return key;
  } finally {
    closeHippoDb(db);
  }
}

type StoredRow = { tenant_id: string; actor: string; ts: string; metadata_json: string; target_id: string | null };

/** Every auth_list row, with the whole stored line so a leaked secret cannot hide in a column. */
function listingRows(): { tenant: string; actor: string; ts: string; meta: unknown; raw: string }[] {
  const db = openHippoDb(home);
  try {
    const sql = `SELECT tenant_id, actor, ts, metadata_json, target_id FROM audit_log WHERE op = 'auth_list' ORDER BY id`;
    // SAFETY: the SELECT names exactly the columns of StoredRow.
    const rows = db.prepare(sql).all() as StoredRow[];
    return rows.map((row) => ({
      tenant: row.tenant_id,
      actor: row.actor,
      ts: row.ts,
      meta: JSON.parse(row.metadata_json),
      raw: JSON.stringify(row),
    }));
  } finally {
    closeHippoDb(db);
  }
}

function secrets(): string[] {
  const db = openHippoDb(home);
  try {
    // SAFETY: the SELECT names exactly the two columns read.
    const rows = db.prepare('SELECT key_id, key_hash FROM api_keys').all() as { key_id: string; key_hash: string }[];
    return rows.flatMap((row) => [row.key_id, row.key_hash]);
  } finally {
    closeHippoDb(db);
  }
}

describe('a key listing leaves one audit row', () => {
  it("names the caller, the company and the rows shown for the company's own list", async () => {
    mint('alder', 'member');
    mint('alder', 'member');
    mint('birch', 'member');
    const ctx = apiCtx(home, 'alder', { subject: 'cli', role: 'admin' });
    expect(await authListRows(ctx, { active: true })).toHaveLength(2);
    // The route asks for one row past the page it shows.
    expect(await authListRows(ctx, { active: false, limit: 2 }, 1)).toHaveLength(2);
    const rows = listingRows();
    expect(rows.map((r) => [r.tenant, r.actor, r.meta])).toEqual([
      ['alder', 'cli', { rows: 2, active: true }],
      ['alder', 'cli', { rows: 1, active: false }],
    ]);
    expect(Number.isNaN(Date.parse(rows[0]!.ts))).toBe(false);
    for (const secret of secrets()) expect(rows.map((r) => r.raw).join()).not.toContain(secret);
  });

  it('files the all-companies list once, and writes nothing for a refused one', async () => {
    mint('alder', 'member');
    mint('birch', 'member');
    const tenantAdmin = apiCtx(home, 'alder', { subject: 'api_key:alder-admin', role: 'admin' });
    await expect(authListAllTenants(tenantAdmin, true)).rejects.toThrow('requires a host admin');
    expect(listingRows()).toEqual([]);
    expect(await authListAllTenants(apiCtx(home, 'alder'), true)).toHaveLength(2);
    expect(listingRows().map((r) => [r.tenant, r.meta])).toEqual([
      ['alder', { rows: 2, active: true, allTenants: true }],
    ]);
  });

  it('still returns the list when the audit write finds the store busy, and counts the failure', async () => {
    mint('alder', 'member');
    const ctx = apiCtx(home, 'alder');
    vi.spyOn(ctx.store, 'appendAuditEvents').mockRejectedValue(new StoreBusyError());
    const failures = auditWriteFailureCount();
    expect(await authListRows(ctx, { active: true })).toHaveLength(1);
    expect(auditWriteFailureCount()).toBe(failures + 1);
  });

  it('over HTTP: one row per answered request, the same answer for a viewer, none when refused', async () => {
    const admin = mint('alder', 'admin');
    const host = mint('default', 'admin');
    const viewer = mintViewer('alder');
    const handle: ServerHandle = await serve({ hippoRoot: home, port: 0 });
    try {
      const get = async (bearer: string, query = '') => {
        const headers = { authorization: `Bearer ${bearer}` };
        const res = await fetch(`${handle.url}/v1/auth/keys${query}`, { headers });
        return { status: res.status, body: JSON.stringify(await res.json()) };
      };
      expect((await get('hk_wrong.wrong')).status).toBe(401);
      expect((await get(admin.plaintext, '?active=maybe')).status).toBe(400);
      expect(listingRows()).toEqual([]);

      expect((await get(admin.plaintext)).status).toBe(200);
      expect((await get(admin.plaintext, '?limit=1')).status).toBe(200);
      expect((await get(host.plaintext)).status).toBe(200);
      const own = await get(viewer.plaintext);
      expect([own.status, own.body.includes(viewer.keyId), own.body.includes(admin.keyId)]).toEqual([200, true, false]);
      expect(listingRows().map((r) => [r.tenant, r.actor, r.meta])).toEqual([
        ['alder', `api_key:${admin.keyId}`, { rows: 2, active: true }],
        ['alder', `api_key:${admin.keyId}`, { rows: 1, active: true }],
        ['default', `api_key:${host.keyId}`, { rows: 1, active: true }],
        ['alder', `api_key:${viewer.keyId}`, { rows: 1, active: true }],
      ]);
    } finally {
      await handle.stop();
    }
  });
});
