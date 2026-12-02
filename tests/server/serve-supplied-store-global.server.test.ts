import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { adminActor } from '../../src/api/index.js';
import { authCreateHookKey } from '../../src/api/auth/hook-key.js';
import { serializeEntry } from '../../src/base/memory/markdown.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { registerWorkspace } from '../../src/host/workspace-registry.js';
import { sqliteStore } from '../../src/entry/store-kit.js';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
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

async function hookKeyOf(root: string): Promise<string> {
  const ctx = apiCtx(root, 'default', adminActor('test'));
  try {
    return (await authCreateHookKey(ctx, { label: 'prompt-hook' })).plaintext;
  } finally {
    await ctx.store.close();
  }
}

function legacyPinProject(label: string, home: string): string {
  const { base } = makeStore(label);
  registerWorkspace(home, base);
  const row = { ...createMemory('the legacy markdown pin'), pinned: true };
  mkdirSync(join(base, '.hippo', 'episodic'), { recursive: true });
  writeFileSync(join(base, '.hippo', 'episodic', `${row.id}.md`), serializeEntry(row));
  return base;
}

it('serve() sets up a supplied store-kit store project on a worker, so the event loop runs while that setup waits for a lock', async () => {
  const home = makeRoot('supplied-setup-global');
  vi.stubEnv('HIPPO_HOME', home);
  const cwd = legacyPinProject('supplied-setup-project', home);
  const key = await hookKeyOf(home);
  const handle = await serve({ hippoRoot: home, store: sqliteStore(home), port: 0 });
  const lock = new DatabaseSync(join(cwd, '.hippo', 'hippo.db'));
  lock.exec('BEGIN IMMEDIATE');
  const release = setTimeout(() => lock.exec('COMMIT'), 100);
  try {
    const res = await fetch(`${handle.url}/v1/context/prompt`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 's-1', cwd, prompt: 'what next', hook_event_name: 'UserPromptSubmit' }),
    });
    const text = await res.text();
    expect({ status: res.status, pinned: text.includes('the legacy markdown pin') }).toEqual({
      status: 200,
      pinned: true,
    });
  } finally {
    clearTimeout(release);
    lock.close();
    await handle.stop();
  }
});

it('serve() checks a read-only prompt key for a supplied store-kit store without making its database', async () => {
  const home = makeRoot('supplied-sealed-key', { init: false });
  vi.stubEnv('HIPPO_HOME', home);
  const handle = await serve({ hippoRoot: home, store: sqliteStore(home), port: 0 });
  try {
    const res = await fetch(`${handle.url}/v1/context/prompt`, {
      method: 'POST',
      headers: {
        authorization: `Bearer hk_${'a'.repeat(24)}.${'b'.repeat(32)}`,
        'content-type': 'application/json',
        'x-hippo-read-only': '1',
      },
      body: JSON.stringify({ session_id: 's-1', cwd: home, prompt: 'what next', hook_event_name: 'UserPromptSubmit' }),
    });
    await res.arrayBuffer();
    expect({ status: res.status, made: existsSync(join(home, 'hippo.db')) }).toEqual({ status: 401, made: false });
  } finally {
    await handle.stop();
  }
});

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
