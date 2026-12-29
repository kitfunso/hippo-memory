// The /v1/vectors reads refuse a malformed body with a 400 that names the field, and POST /v1/vectors/nearest answers the
// served store's nearest ids for the caller's tenant.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AuthResolver, ResolvedBearer, ServerHandle } from '../../src/server.js';
import type { JsonValue } from '../../src/base/util/json.js';
import { MAX_ID_LEN, MAX_LIST_LIMIT } from '../../src/base/util/limits.js';
import { readLocalKey } from '../../src/surface/server/local-key.js';
import { mintAdminKey, serveAsAdmin } from '../_helpers/admin-server.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import { adminActor } from '../../src/api/index.js';
import { authCreateHookKey } from '../../src/api/auth/hook-key.js';
import { loopbackReply } from '../../src/surface/http/loopback-http.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { seedVectorRows } from '../_helpers/vector-rows.js';
import { needsHippoDb, serve } from '../_helpers/store-switch.js';
import { restubBeforeEach } from '../_helpers/restub-before-each.js';

const SPEC = { tenantId: 'default', includeSuperseded: false };

let handle: ServerHandle;

beforeAll(async () => {
  vi.stubEnv('HIPPO_HOME', makeRoot('nearest-route-global'));
  const root = makeRoot('nearest-route');
  seedVectorRows(root, [
    { id: 'far', tenantId: 'default', vector: [0, 1, 0] },
    { id: 'nearest', tenantId: 'default', vector: [1, 0, 0] },
    { id: 'near', tenantId: 'default', vector: [1, 0.2, 0] },
    { id: 'elsewhere', tenantId: 'other', vector: [1, 0, 0] },
  ]);
  handle = await serveAsAdmin({ hippoRoot: root, port: 0, keep: ['vectors'] });
});

restubBeforeEach('HIPPO_HOME');

afterAll(async () => {
  await handle.stop();
  vi.unstubAllEnvs();
});

async function post(
  body: JsonValue,
  read = 'nearest',
): Promise<{ status: number; json: { ids?: string[]; error?: string } }> {
  const res = await fetch(`${handle.url}/v1/vectors/${read}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

describe('POST /v1/vectors/nearest', () => {
  it.each([
    ['no vector', { spec: SPEC }, 'vector must be an array of 1 to 4096 numbers'],
    ['an empty vector', { vector: [], spec: SPEC }, 'vector must be an array of 1 to 4096 numbers'],
    ['a vector past 4096', { vector: Array(4097).fill(0), spec: SPEC }, 'vector must be an array of 1 to 4096 numbers'],
    ['a vector with a string', { vector: [1, '0'], spec: SPEC }, 'vector must hold finite numbers only'],
    ['no spec', { vector: [1, 0, 0] }, 'spec must be an object'],
    [
      'no includeSuperseded',
      { vector: [1, 0, 0], spec: { tenantId: 'default' } },
      'spec.includeSuperseded must be a boolean',
    ],
    [
      'a limit of 0',
      { vector: [1, 0, 0], spec: { ...SPEC, limit: 0 } },
      `spec.limit must be an integer from 1 to ${MAX_LIST_LIMIT}`,
    ],
    [
      'a long tenant',
      { vector: [1, 0, 0], spec: { ...SPEC, tenantId: 'x'.repeat(MAX_ID_LEN + 1) } },
      `spec.tenantId must be a string of at most ${MAX_ID_LEN} characters`,
    ],
    [
      'an unknown scope mode',
      { vector: [1, 0, 0], spec: { ...SPEC, scope: { mode: 'all', value: 'x' } } },
      'spec.scope.mode must be default-deny, exact or default-deny-or-exact',
    ],
    [
      '65 origins',
      { vector: [1, 0, 0], spec: { ...SPEC, origin: Array(65).fill('p') } },
      'spec.origin must be a string or a list of at most 64',
    ],
  ])('answers 400 to %s', async (_name, body, error) => {
    expect(await post(body)).toEqual({ status: 400, json: { error } });
  });

  it.skipIf(needsHippoDb('team'))("answers the caller's tenant's nearest ids, and 403 for another tenant", async () => {
    expect(await post({ vector: [1, 0, 0], spec: { ...SPEC, limit: 2, scope: { mode: 'default-deny' } } })).toEqual({
      status: 200,
      json: { ids: ['nearest', 'near'] },
    });
    expect((await post({ vector: [1, 0, 0], spec: { ...SPEC, tenantId: 'other' } })).status).toBe(403);
  });

  it('answers 400 to an admin key whose read names no scope', async () => {
    expect(await post({ vector: [1, 0, 0], spec: { ...SPEC, limit: 2 } })).toEqual({
      status: 400,
      json: { error: 'a nearest-row read must name a scope' },
    });
  });
});

const PEOPLE = new Map<string, ResolvedBearer>([
  ['ext.viewer', { tenantId: 'default', subject: 'viewer@corp.example', role: 'viewer' }],
  ['ext.member', { tenantId: 'default', subject: 'member@corp.example', role: 'member' }],
  ['ext.admin', { tenantId: 'default', subject: 'admin@corp.example', role: 'admin' }],
]);
const resolver: AuthResolver = (token) => PEOPLE.get(token) ?? null;
const HOST_ADMIN = 'a minted host admin key';
const REFUSAL = 'a nearest-row read must name a scope';

interface NearestSpec {
  tenantId: string;
  includeSuperseded: boolean;
  scope?: { mode: 'default-deny' };
  origin?: string;
}

interface NearestReply {
  status: number;
  ids: string[];
  error: string | undefined;
}

describe('POST /v1/vectors/nearest from each kind of key', () => {
  let root: string;
  let keyed: ServerHandle;
  let hostAdminKey: string;
  let memberKey: string;

  beforeAll(async () => {
    root = makeRoot('nearest-route-keys', { config: { embeddings: { enabled: false } } });
    seedVectorRows(root, [
      { id: 'public', tenantId: 'default', vector: [0, 1, 0] },
      { id: 'slackpriv', tenantId: 'default', scope: 'slack:private:C1', vector: [1, 0, 0] },
      { id: 'personalA', tenantId: 'default', scope: 'personal:private:oid-a', vector: [1, 0.1, 0] },
      { id: 'quarantined', tenantId: 'default', scope: 'quarantine:private:x', vector: [1, 0.2, 0] },
    ]);
    hostAdminKey = mintAdminKey(root);
    const db = openHippoDb(root);
    try {
      memberKey = createApiKey(db, { tenantId: 'default', label: 'nearest-member' }).plaintext;
    } finally {
      closeHippoDb(db);
    }
    keyed = await serve({
      hippoRoot: root,
      host: '127.0.0.1',
      port: 0,
      authResolver: resolver,
      rateLimits: { perCaller: 'off' },
      keep: ['vectors'],
    });
  }, 30_000);

  afterAll(async () => {
    await keyed.stop();
    removeDir(root);
  });

  async function nearest(token: string, named = false, origin?: string): Promise<NearestReply> {
    const spec: NearestSpec = { ...SPEC };
    if (named) spec.scope = { mode: 'default-deny' };
    if (origin !== undefined) spec.origin = origin;
    const res = await fetch(`${keyed.url}/v1/vectors/nearest`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ vector: [1, 0, 0], spec }),
    });
    const json: { ids?: string[]; error?: string } = await res.json();
    return { status: res.status, ids: json.ids ?? [], error: json.error };
  }

  it.each(['ext.viewer', 'ext.member', 'ext.admin'])(
    'answers 400 to %s with no scope and names no row',
    async (token) => {
      expect(await nearest(token)).toEqual({ status: 400, ids: [], error: REFUSAL });
      expect(await nearest(token, false, 'proj')).toEqual({ status: 400, ids: [], error: REFUSAL });
    },
  );

  it.skipIf(needsHippoDb('team'))(
    'answers 400 to a minted member key with no scope, with or without a project',
    async () => {
      expect(await nearest(memberKey)).toEqual({ status: 400, ids: [], error: REFUSAL });
      expect(await nearest(memberKey, false, 'proj')).toEqual({ status: 400, ids: [], error: REFUSAL });
    },
  );

  it.skipIf(needsHippoDb('team'))(
    'answers the local key every row of its tenant with no scope, nearest first',
    async () => {
      const key = readLocalKey(root);
      if (key === undefined) throw new Error(`serve() wrote no key file under ${root}`);
      expect(await nearest(key)).toEqual({
        status: 200,
        ids: ['slackpriv', 'personalA', 'quarantined', 'public'],
      });
    },
  );

  it.skipIf(needsHippoDb('team')).each(['ext.viewer', 'ext.member', 'ext.admin', HOST_ADMIN])(
    'answers %s only the rows its recall reaches under default-deny',
    async (who) => {
      expect(await nearest(who === HOST_ADMIN ? hostAdminKey : who, true)).toEqual({ status: 200, ids: ['public'] });
    },
  );
});

describe('POST /v1/vectors/query', () => {
  it.each([
    ['no text', { weights: 'w' }, 'text must be a string of 1 to 4000 characters'],
    ['an empty text', { text: '', weights: 'w' }, 'text must be a string of 1 to 4000 characters'],
    ['a text past 4000', { text: 'x'.repeat(4001), weights: 'w' }, 'text must be a string of 1 to 4000 characters'],
    ['no weights', { text: 'deploy' }, `weights must be a string of at most ${MAX_ID_LEN} characters`],
  ])('refuses %s with a 400', async (_name, body, error) => {
    const reply = await post(body, 'query');
    expect([reply.status, reply.json.error]).toEqual([400, error]);
  });
});

describe('who may ask the /v1/vectors reads', () => {
  const BODIES = {
    // With a project, which a port-only store's callers must name.
    nearest: { vector: [1, 0, 0], spec: { ...SPEC, scope: { mode: 'default-deny' }, origin: '' } },
    query: { text: 'deploy', weights: 'w' },
  } as const;
  let keyed: ServerHandle;
  const keys = new Map([
    ['viewer', 'ext.viewer'],
    ['unknown', 'hk_not.a-key'],
  ]);

  beforeAll(async () => {
    const root = makeRoot('vectors-door', { config: { embeddings: { enabled: false } } });
    seedVectorRows(root, [{ id: 'public', tenantId: 'default', vector: [0, 1, 0] }]);
    keyed = await serve({ hippoRoot: root, port: 0, authResolver: resolver, keep: ['vectors'] });
    const admin = apiCtx(root, 'default', adminActor('test'));
    try {
      keys.set('hook', (await authCreateHookKey(admin, { label: 'door' })).plaintext);
      keys.set('local', readLocalKey(root) ?? '');
    } finally {
      await admin.store.close();
    }
  });

  afterAll(() => keyed.stop());

  const EVIL = 'http://birch.example';
  it.each([
    ['its own local key', 'local', {}, undefined, 200],
    ['a viewer', 'viewer', {}, undefined, 200],
    ['no key', undefined, {}, undefined, 401],
    ['an unknown key', 'unknown', {}, undefined, 401],
    ['a key made for the prompt hook alone', 'hook', {}, undefined, 403],
    [
      'no key, from a page of another site',
      undefined,
      { origin: EVIL, 'sec-fetch-site': 'cross-site' },
      undefined,
      401,
    ],
    ['no key, by a name that was bound to this machine', undefined, { host: 'birch.example' }, undefined, 401],
    ['no key, through a proxy', undefined, { 'x-forwarded-for': '203.0.113.7' }, undefined, 401],
    ['a body past the cap', 'viewer', {}, JSON.stringify({ text: 'x'.repeat(1024 * 1024) }), 413],
    ['a body that is no JSON', 'viewer', {}, 'deploy', 400],
  ])('answers %s the same on both', async (_name, key, headers, body, status) => {
    const [nearest, query] = await Promise.all(
      (['nearest', 'query'] as const).map((read) =>
        loopbackReply(`${keyed.url}/v1/vectors/${read}`, {
          headers: {
            'content-type': 'application/json',
            ...(key !== undefined && { authorization: `Bearer ${keys.get(key)}` }),
            ...headers,
          },
          body: body ?? JSON.stringify(BODIES[read]),
          timeoutMs: 5_000,
          maxBytes: 64 * 1024,
        }),
      ),
    );
    expect([nearest.status, query.status]).toEqual([status, status]);
    if (status !== 200) expect(query.text).toBe(nearest.text);
  });
});
