import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { createApiKey, readApiKeyRecord } from '../../src/store/sqlite/keys/auth.js';
import { DEFAULT_KEY_TTL_DAYS } from '../../src/base/scope/api-key.js';
import { makeRoot } from '../_helpers/make-root.js';
import { both, forAll, just, oneOf, pick } from '../_helpers/property.js';

let home: string;
beforeEach(() => {
  home = makeRoot('key-defaults');
});

describe('store createApiKey defaults', () => {
  it('mints a member key that expires, matching the API layer', () => {
    const db = openHippoDb(home);
    try {
      const { keyId } = createApiKey(db, { tenantId: 'default' });
      const rec = readApiKeyRecord(db, keyId)!;
      expect(rec.role).toBe('member');
      const days = (Date.parse(rec.expiresAt!) - Date.now()) / 86_400_000;
      expect(Math.round(days)).toBe(DEFAULT_KEY_TTL_DAYS);
    } finally {
      closeHippoDb(db);
    }
  });

  it('still mints an admin key when asked', () => {
    const db = openHippoDb(home);
    try {
      const { keyId } = createApiKey(db, { tenantId: 'default', role: 'admin' });
      expect(readApiKeyRecord(db, keyId)!.role).toBe('admin');
    } finally {
      closeHippoDb(db);
    }
  });
});

describe('a key the store mints from any options', () => {
  it('is a member key unless asked for admin, and expires when asked or after the default days', async () => {
    const roles = oneOf([just(undefined), pick(['admin', 'member'] as const)]);
    const expiries = oneOf([just(undefined), pick(['2026-01-01T00:00:00.000Z', '2099-06-30T12:00:00.000Z'])]);
    const now = Date.parse('2026-06-15T09:30:00.000Z');
    const defaultExpiry = new Date(now + DEFAULT_KEY_TTL_DAYS * 86_400_000).toISOString();
    vi.useFakeTimers({ now, toFake: ['Date'] });
    const db = openHippoDb(home);
    try {
      await forAll(0x0763, 20, both(roles, expiries), ([role, expiresAt]) => {
        const { keyId } = createApiKey(db, { tenantId: 'default', role, expiresAt });
        const rec = readApiKeyRecord(db, keyId);
        expect({ role: rec?.role, expiresAt: rec?.expiresAt }).toEqual({
          role: role ?? 'member',
          expiresAt: expiresAt ?? defaultExpiry,
        });
      });
    } finally {
      closeHippoDb(db);
      vi.useRealTimers();
    }
  });
});
