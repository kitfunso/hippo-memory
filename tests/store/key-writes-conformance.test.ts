// KeyWrites answers: the same values, the same errors and the same audit rows.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { HOOK_AUDIENCE, mintApiKey, type HookAudience } from '../../src/base/scope/api-key.js';
import type { ApiKeyListRow, ApiKeyRecord, KeyListQuery, NewApiKey } from '../../src/entry/store-kit.js';
import {
  runOnFixture,
  seedTwoTenants,
  TENANT_A,
  type GroupCall,
  type SideResult,
  type TwoTenantFixture,
} from '../_helpers/store-conformance.js';
import { type TenantId } from '../../src/base/util/tenant.js';
import { OWNED_SCOPE, OWNER, seedOwnedKeys, type OwnedKeys } from '../_helpers/owned-keys.js';

const NOW = '2026-03-01T12:00:05.000Z';
const EXPIRES = '2026-04-01T12:00:05.000Z';

/** Every value a call below resolves to: nothing, revoked ids, listed rows, a key record or revoked_at read back, or whether a write was refused. */
type KeyWritesValue = void | string[] | ApiKeyListRow[] | ApiKeyRecord | string | null | undefined;
type Call = GroupCall<'keyWrites', KeyWritesValue>;
type Side = SideResult<KeyWritesValue>;

let fixture: TwoTenantFixture;
let owned: OwnedKeys;
let baseline: Side;

async function conforms(calls: readonly Call[]): Promise<Side> {
  return runOnFixture(fixture, 'keyWrites', calls);
}

function newKey(fields: Partial<NewApiKey> = {}): NewApiKey {
  const { keyId, keyHash } = mintApiKey();
  return {
    keyId,
    keyHash,
    tenantId: TENANT_A,
    label: 'new',
    role: 'member',
    createdAt: NOW,
    ownerSubject: null,
    expiresAt: null,
    ...fields,
  };
}

const selfKey = (tenantId = TENANT_A): NewApiKey & { ownerSubject: string; expiresAt: string } => ({
  ...newKey({ tenantId }),
  ownerSubject: OWNER,
  expiresAt: EXPIRES,
});
const SELF_META = { label: 'new', role: 'member', self: true, expiresAt: EXPIRES };
const createSelf =
  (key: NewApiKey & { ownerSubject: string; expiresAt: string }, perSubject: number): Call =>
  (g) =>
    g.changeApiKey('create_self', { key, actor: OWNER, metadata: SELF_META, perSubject });
type ListQuery = Omit<KeyListQuery, 'tenantId'> & { tenantId?: TenantId };
const list =
  (query: ListQuery): Call =>
  (g) =>
    g.listApiKeys({ tenantId: TENANT_A, ...query });
const listIds =
  (query: ListQuery): Call =>
  async (g) =>
    (await g.listApiKeys({ tenantId: TENANT_A, ...query })).map((r) => r.key.keyId);
const revokedAtOf =
  (keyId: string): Call =>
  async (_g, store) =>
    (await store.findApiKey(keyId))?.revokedAt;

// SAFETY: lists outside the one-audience tuple, as a caller outside TypeScript sends them, to prove the runtime check.
const audienceNamed = (scopes: readonly string[]): readonly [HookAudience] => scopes as readonly [HookAudience];

const valueOf = (side: Side, i: number): KeyWritesValue => {
  const outcome = side.outcomes[i];
  return outcome !== undefined && 'value' in outcome ? outcome.value : undefined;
};

beforeAll(async () => {
  fixture = seedTwoTenants();
  owned = seedOwnedKeys(fixture);
  baseline = await conforms([]);
});

afterAll(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('KeyWrites.changeApiKey create_self', () => {
  it('leaves room for the new key: a cap of 2 revokes only the oldest', async () => {
    const side = await conforms([createSelf(selfKey(), 2), revokedAtOf(owned.liveNew)]);
    expect(side.outcomes).toEqual([{ value: [owned.liveOld] }, { value: null }]);
  });
});

describe('KeyWrites.listApiKeys', () => {
  it('filters by owner and by key id inside the tenant, and carries scope grants', async () => {
    const { memberA, memberB } = fixture.keys;
    const side = await conforms([
      listIds({ ownerSubject: OWNER, active: false }),
      list({ keyId: memberA, active: true }),
      list({ keyId: memberB, active: false }),
    ]);
    expect(side.outcomes[0]).toEqual({ value: [owned.liveNew, owned.revoked, owned.expired, owned.liveOld] });
    expect(valueOf(side, 1)).toEqual([
      expect.objectContaining({
        key: expect.objectContaining({ keyId: memberA, scopes: [OWNED_SCOPE], ownerSubject: null }),
      }),
    ]);
    expect(valueOf(side, 2)).toEqual([]);
  });
});

describe('KeyWrites scope grants and audience keys', () => {
  const addedRows = (side: Side): number => side.audit.length - baseline.audit.length;

  it('type:assert:src/store/sqlite/keys/keys.ts:assertGrantable', async () => {
    const { memberA, revokedA } = fixture.keys;
    const keys = [memberA, owned.expired, revokedA, owned.revoked];
    const cases = keys.flatMap((keyId) => (['auth_grant', 'auth_ungrant'] as const).map((op) => ({ keyId, op })));
    const side = await conforms(
      cases.map(
        ({ keyId, op }): Call =>
          (g) =>
            g.changeApiKey('scope', { tenantId: TENANT_A, keyId, scope: 'slack:private:Cops', op, actor: 'cli' }),
      ),
    );
    const revoked = new Set([revokedA, owned.revoked]);
    const answerOf = ({ keyId, op }: { keyId: string; op: string }) =>
      op === 'auth_grant' && revoked.has(keyId)
        ? { error: `ConflictError: ${keyId} is revoked; a grant on it would never apply` }
        : { value: undefined };
    expect(side.outcomes).toEqual(cases.map(answerOf));
    expect(addedRows(side)).toBe(cases.length - revoked.size);
  });

  it('type:assert:src/store/sqlite/keys/keys.ts:assertHookAudience', async () => {
    const near = [HOOK_AUDIENCE, '', `${HOOK_AUDIENCE} `, HOOK_AUDIENCE.toUpperCase(), 'route:context', 'recall'];
    const lists = [[], ...near.map((a) => [a]), ...near.flatMap((a) => near.map((b) => [a, b]))];
    const side = await conforms(
      lists.map(
        (scopes): Call =>
          (g) =>
            g.createAudienceKey!({ key: newKey(), actor: 'cli', metadata: {}, scopes: audienceNamed(scopes) }),
      ),
    );
    const refusal = 'BadRequestError: an audience key opens only';
    const answerOf = (o: Side['outcomes'][number]) =>
      'error' in o ? (o.error.startsWith(refusal) ? 'refused' : o.error) : 'stored';
    const onlyHook = (scopes: string[]) => scopes.length === 1 && scopes[0] === HOOK_AUDIENCE;
    expect(side.outcomes.map(answerOf)).toEqual(lists.map((scopes) => (onlyHook(scopes) ? 'stored' : 'refused')));
    expect(addedRows(side)).toBe(1);
  });
});
