import { afterEach, expect, it, vi } from 'vitest';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { sqliteStore } from '../../src/entry/store-kit.js';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import { globalLink, legacyStore, savedOrigins } from '../_helpers/moved-global.js';
import { serve } from '../_helpers/store-switch.js';

const REMOTE_ID = 'github.com/acme/supplied-store';

afterEach(() => {
  vi.unstubAllEnvs();
});

function keyOf(root: string): string {
  const db = openHippoDb(root);
  try {
    return createApiKey(db, { tenantId: 'default', label: 'supplied-store' }).plaintext;
  } finally {
    closeHippoDb(db);
  }
}

it('serve() names a legacy row in a supplied store-kit store by the global folder it started with, after HIPPO_HOME moves', async ({
  skip,
}) => {
  const home = globalLink('supplied-global');
  if (home === null) return skip('this machine cannot make a folder link');
  vi.stubEnv('HIPPO_HOME', home.link);
  const { root } = legacyStore('supplied-global-project', REMOTE_ID);
  const key = keyOf(root);
  const handle = await serve({ hippoRoot: root, store: sqliteStore(root), port: 0 });
  try {
    home.move();
    const res = await fetch(`${handle.url}/v1/memories?q=markdown`, { headers: { authorization: `Bearer ${key}` } });
    expect(res.status).toBe(200);
    await res.arrayBuffer();
  } finally {
    await handle.stop();
  }
  expect(savedOrigins(root)).toEqual([REMOTE_ID]);
});
