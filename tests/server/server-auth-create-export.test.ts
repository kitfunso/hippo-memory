import { describe, it, expect } from 'vitest';
import { authCreate, authCreateHookKey, ForbiddenError, type Context } from '../../src/server.js';
import { HOOK_AUDIENCE } from '../../src/base/scope/api-key.js';
import { sqliteStore, StoreBusyError, type HippoStore } from '../../src/entry/store-kit.js';
import { validateApiKey } from '../../src/store/sqlite/keys/auth.js';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { recordStatements } from '../_helpers/count-statements.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadConfig } from '../../src/host/config-file.js';
import { StoreNotPortedError } from '../../src/base/util/store-blocked.js';
import { BadRequestError } from '../../src/base/errors/api-errors.js';
import { mintApiKey } from '../../src/base/scope/api-key.js';
import type { KeyMint } from '../../src/entry/store-kit.js';

// hippo-enterprise's `key create --store` mints through this subpath export.
describe('hippo-memory/server exports authCreate and authCreateHookKey', () => {
  it('mints a key into the named store for the given tenant and role', async () => {
    const root = makeRoot('server-auth-create', { init: false });
    const ctx: Context = {
      store: sqliteStore(root),
      config: loadConfig(root),
      tenantId: 'acme',
      actor: { subject: 'addon:install', role: 'admin', hostAdmin: true },
    };
    const minted = await authCreate(ctx, { label: 'first-admin', role: 'admin' });
    expect(minted.tenantId).toBe('acme');
    expect(minted.role).toBe('admin');
    const db = openHippoDb(root);
    try {
      expect(validateApiKey(db, minted.plaintext)).toMatchObject({ valid: true, tenantId: 'acme', role: 'admin' });
    } finally {
      closeHippoDb(db);
    }
  });

  it('mints a prompt hook key for an admin caller and refuses a member caller', async () => {
    const root = makeRoot('server-auth-hook-key', { init: false });
    const ctx = (role: 'admin' | 'member'): Context => ({
      store: sqliteStore(root),
      config: loadConfig(root),
      tenantId: 'acme',
      actor: { subject: 'addon:install', role },
    });
    const minted = await authCreateHookKey(ctx('admin'), { label: 'prompt-hook' });
    const db = openHippoDb(root);
    try {
      expect(validateApiKey(db, minted.plaintext)).toMatchObject({
        valid: true,
        tenantId: 'acme',
        role: 'member',
        scopes: [HOOK_AUDIENCE],
      });
    } finally {
      closeHippoDb(db);
    }
    await expect(authCreateHookKey(ctx('member'), { label: 'not-mine' })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('refuses a prompt hook key before it writes when the store cannot keep the audience with the key', async () => {
    const root = makeRoot('server-auth-hook-key-unported', { init: false });
    const sqlite = sqliteStore(root);
    const { changeApiKey, listApiKeys } = sqlite.keyWrites;
    const ctx: Context = {
      store: { ...sqlite, keyWrites: { changeApiKey, listApiKeys } },
      config: loadConfig(root),
      tenantId: 'acme',
      actor: { subject: 'addon:install', role: 'admin', hostAdmin: true },
    };
    await expect(authCreateHookKey(ctx, { label: 'prompt-hook' })).rejects.toBeInstanceOf(StoreNotPortedError);
    await expect(authCreateHookKey(ctx, { label: 'bad-ttl', ttlDays: -1 })).rejects.toBeInstanceOf(StoreNotPortedError);
    expect(await listApiKeys({ tenantId: 'acme', active: false })).toEqual([]);
    await expect(authCreate(ctx, { label: 'plain', role: 'member' })).resolves.toMatchObject({ role: 'member' });
  });

  it('refuses a member a prompt hook key as forbidden before it asks whether the store can keep one', async () => {
    const root = makeRoot('server-hook-key-member-first', { init: false });
    const sqlite = sqliteStore(root);
    const { changeApiKey, listApiKeys } = sqlite.keyWrites;
    const ctx: Context = {
      store: { ...sqlite, keyWrites: { changeApiKey, listApiKeys } },
      config: loadConfig(root),
      tenantId: 'acme',
      actor: { subject: 'member-key', role: 'member' },
    };
    await expect(authCreateHookKey(ctx, { label: 'prompt-hook' })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('refuses an audience key with no audience or another one before it writes', async () => {
    const sqlite = sqliteStore(makeRoot('server-audience-refused', { init: false }));
    const loose: { createAudienceKey?(mint: KeyMint & { readonly scopes: readonly string[] }): Promise<void> } =
      sqlite.keyWrites;
    for (const scopes of [[], ['route:other'], [HOOK_AUDIENCE, 'route:other']]) {
      const { keyId, keyHash } = mintApiKey();
      const key = {
        keyId,
        keyHash,
        tenantId: 'acme',
        label: 'hook',
        role: 'member' as const,
        createdAt: '2026-12-01T00:00:00.000Z',
        ownerSubject: null,
        expiresAt: null,
      };
      await expect(loose.createAudienceKey?.({ key, actor: 'test', metadata: {}, scopes })).rejects.toBeInstanceOf(
        BadRequestError,
      );
    }
    expect(await sqlite.keyWrites.listApiKeys({ tenantId: 'acme', active: false })).toEqual([]);
  });

  it('builds a sqlite store for no folder without opening a database, which is how the add-on probes for keyWrites', () => {
    const built = recordStatements((): HippoStore => sqliteStore(''));
    expect(built.result.keyWrites?.changeApiKey).toBeTypeOf('function');
    expect(built.statements).toEqual([]);
  });

  it('builds a StoreBusyError from no message and a cause, which is how the add-on wraps a driver error', () => {
    const cause = new Error('lock timeout');
    const busy = new StoreBusyError(undefined, { cause });
    expect(busy.cause).toBe(cause);
    expect(busy.message).toMatch(/^store busy/);
  });
});
