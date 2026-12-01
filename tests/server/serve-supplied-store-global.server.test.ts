import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { sqliteStore } from '../../src/entry/store-kit.js';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import { makeRoot } from '../_helpers/make-root.js';
import { globalLink, legacyStore, savedOrigins } from '../_helpers/moved-global.js';
import { serve } from '../_helpers/store-switch.js';
import { trySymlink } from '../_helpers/symlink.js';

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

it('serve() keeps a supplied store-kit store on the folder its link named at start, so a key of the new target is refused', async ({
  skip,
}) => {
  vi.stubEnv('HIPPO_HOME', makeRoot('supplied-link-global'));
  const started = makeRoot('supplied-link-started');
  const moved = makeRoot('supplied-link-moved');
  const link = join(makeRoot('supplied-link', { init: false }), 'store');
  if (!trySymlink(started, link, 'junction')) return skip('this machine cannot make a folder link');
  const keys = [keyOf(started), keyOf(moved)];
  const handle = await serve({ hippoRoot: link, store: sqliteStore(link), port: 0 });
  const statuses: number[] = [];
  try {
    unlinkSync(link);
    if (!trySymlink(moved, link, 'junction')) throw new Error(`could not point ${link} at ${moved}`);
    for (const key of keys) {
      const res = await fetch(`${handle.url}/v1/memories?q=markdown`, { headers: { authorization: `Bearer ${key}` } });
      await res.arrayBuffer();
      statuses.push(res.status);
    }
  } finally {
    await handle.stop();
  }
  expect(statuses).toEqual([200, 401]);
});
