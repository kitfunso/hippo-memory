// Another tenant's admin key is a tenant admin, never the host's: it cannot read the host tenant's audit rows over
// HTTP, while the host's own admin key can read any tenant's.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ServerHandle } from '../../src/server.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import { mintAdminKey } from '../_helpers/admin-server.js';
import { makeRoot } from '../_helpers/make-root.js';
import { restubBeforeEach } from '../_helpers/restub-before-each.js';
import { serve } from '../_helpers/store-switch.js';
import { resolveTenantId } from '../../src/surface/server/boot.js';

const HOST_TENANT = resolveTenantId({});
const OTHER_TENANT = 'other-tenant';

let handle: ServerHandle;
let hostAdminKey: string;
let otherAdminKey: string;

beforeAll(async () => {
  vi.stubEnv('HIPPO_HOME', makeRoot('tenant-admin-global'));
  const root = makeRoot('tenant-admin');
  hostAdminKey = mintAdminKey(root);
  const db = openHippoDb(root);
  try {
    otherAdminKey = createApiKey(db, { tenantId: OTHER_TENANT, label: 'other-admin', role: 'admin' }).plaintext;
  } finally {
    closeHippoDb(db);
  }
  handle = await serve({ hippoRoot: root, port: 0, rateLimits: { perCaller: 'off' } });
});

restubBeforeEach('HIPPO_HOME');

afterAll(async () => {
  await handle.stop();
  vi.unstubAllEnvs();
});

const audit = async (key: string, tenant: string): Promise<{ status: number; error?: string }> => {
  const res = await fetch(`${handle.url}/v1/audit?tenant=${tenant}`, { headers: { authorization: `Bearer ${key}` } });
  const body: { error?: string } | unknown[] = await res.json();
  return { status: res.status, ...(!Array.isArray(body) && { error: body.error }) };
};

describe('GET /v1/audit?tenant= across tenants', () => {
  it("refuses another tenant's admin key the host tenant's rows, while the host admin key reads any tenant's", async () => {
    expect(await audit(hostAdminKey, OTHER_TENANT)).toEqual({ status: 200 });
    expect(await audit(otherAdminKey, OTHER_TENANT)).toEqual({ status: 200 });
    expect(await audit(otherAdminKey, HOST_TENANT)).toMatchObject({ status: 403 });
  });
});
