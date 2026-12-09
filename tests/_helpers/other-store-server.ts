// Request lines, a stub store and API keys the server-other-store tests share.
import { randomBytes, scryptSync } from 'node:crypto';
import { sqliteStore, type ApiKeyRecord, type HippoStore } from '../../src/entry/store-kit.js';
import { FOLDER_GROUPS, withoutFolderGroups } from './port-only-store.js';
import { V1_ROWS } from './v1-route-rows.js';

/** A V1_ROWS key as a request line, each :param slot filled with 1. */
const requestLine = (key: string): string => key.replace(/:\w+/g, '1');

// The folder groups, none of which the stub holds.
const FOLDER_NEEDS: ReadonlySet<string> = new Set(FOLDER_GROUPS);

export function localFileRoutes(): string[] {
  return V1_ROWS.filter(
    ({ route }) =>
      (route.storeReady !== undefined && FOLDER_NEEDS.has(route.storeReady)) ||
      route.hippoDbOnly !== undefined ||
      route.runsSleep === true,
  ).map(({ key }) => requestLine(key));
}

/** hippo.db's groups, each fenced by serve() for a 'stub' store so a handler reaching one answers 501, without the
 * optional groups. */
export function stubStore(root: string, base: Partial<HippoStore>): HippoStore {
  return {
    ...withoutFolderGroups(sqliteStore(root)),
    kind: 'stub',
    readiness: undefined,
    lastRecall: undefined,
    ...base,
  };
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const base32 = (n: number): string => Array.from(randomBytes(n), (b) => BASE32[b % 32]).join('');

interface TestKey {
  keyId: string;
  plaintext: string;
  record: ApiKeyRecord;
}

export function newKey(role: 'member' | 'admin' = 'member'): TestKey {
  const keyId = `hk_${base32(24)}`;
  const plaintext = `${keyId}.${base32(32)}`;
  const salt = randomBytes(16);
  const keyHash = `scrypt$${salt.toString('hex')}$${scryptSync(plaintext, salt, 32).toString('hex')}`;
  return {
    keyId,
    plaintext,
    record: { keyHash, tenantId: 'default', revokedAt: null, role, scopes: [], expiresAt: null },
  };
}

export const bearer = (key: TestKey) => ({ authorization: `Bearer ${key.plaintext}` });
