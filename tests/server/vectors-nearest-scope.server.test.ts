import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuthResolver, ResolvedBearer, ServerHandle } from '../../src/server.js';
import { readLocalKey } from '../../src/surface/server/local-key.js';
import { mintAdminKey } from '../_helpers/admin-server.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { needsHippoDb, serve } from '../_helpers/store-switch.js';
import { seedVectorRows } from '../_helpers/vector-rows.js';

const TENANT = 'default';
const REFUSAL = 'a nearest-row read must name a scope';
const PEOPLE = new Map<string, ResolvedBearer>([
  ['ext.viewer', { tenantId: TENANT, subject: 'viewer@corp.example', role: 'viewer' }],
  ['ext.member', { tenantId: TENANT, subject: 'member@corp.example', role: 'member' }],
  ['ext.admin', { tenantId: TENANT, subject: 'admin@corp.example', role: 'admin' }],
]);
const resolver: AuthResolver = (token) => PEOPLE.get(token) ?? null;

let root: string;
let handle: ServerHandle;
let hostAdminKey: string;

beforeAll(async () => {
  root = makeRoot('nearest-scope', { config: { embeddings: { enabled: false } } });
  seedVectorRows(root, [
    { id: 'public', tenantId: TENANT, vector: [0, 1, 0] },
    { id: 'slackpriv', tenantId: TENANT, scope: 'slack:private:C1', vector: [1, 0, 0] },
    { id: 'personalA', tenantId: TENANT, scope: 'personal:private:oid-a', vector: [1, 0.1, 0] },
    { id: 'quarantined', tenantId: TENANT, scope: 'quarantine:private:x', vector: [1, 0.2, 0] },
  ]);
  hostAdminKey = mintAdminKey(root);
  handle = await serve({
    hippoRoot: root,
    host: '127.0.0.1',
    port: 0,
    authResolver: resolver,
    rateLimits: { perCaller: 'off' },
    keep: ['vectors'],
  });
}, 30_000);

afterAll(async () => {
  await handle.stop();
  removeDir(root);
});

interface NearestSpec {
  tenantId: string;
  includeSuperseded: boolean;
  scope?: { mode: 'default-deny' };
}

interface NearestReply {
  status: number;
  ids: string[];
  error: string | undefined;
}

async function nearest(token: string, named = false): Promise<NearestReply> {
  const spec: NearestSpec = { tenantId: TENANT, includeSuperseded: false };
  if (named) spec.scope = { mode: 'default-deny' };
  const res = await fetch(`${handle.url}/v1/vectors/nearest`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ vector: [1, 0, 0], spec }),
  });
  const json: { ids?: string[]; error?: string } = await res.json();
  return { status: res.status, ids: json.ids ?? [], error: json.error };
}

describe('POST /v1/vectors/nearest with no spec.scope', () => {
  it.each(['ext.viewer', 'ext.member', 'ext.admin'])('answers 400 to %s and names no row', async (token) => {
    expect(await nearest(token)).toEqual({ status: 400, ids: [], error: REFUSAL });
  });

  it('answers 400 to a minted host admin key and names no row', async () => {
    expect(await nearest(hostAdminKey)).toEqual({ status: 400, ids: [], error: REFUSAL });
  });

  it.skipIf(needsHippoDb('team'))('answers the local key every row of its tenant, nearest first', async () => {
    const key = readLocalKey(root);
    if (key === undefined) throw new Error(`serve() wrote no key file under ${root}`);
    expect(await nearest(key)).toEqual({
      status: 200,
      ids: ['slackpriv', 'personalA', 'quarantined', 'public'],
    });
  });
});

describe('POST /v1/vectors/nearest with a default-deny scope', () => {
  it.skipIf(needsHippoDb('team')).each(['ext.viewer', 'ext.member', 'ext.admin'])(
    'answers %s only the rows its recall reaches',
    async (token) => {
      expect(await nearest(token, true)).toEqual({ status: 200, ids: ['public'] });
    },
  );

  it.skipIf(needsHippoDb('team'))('answers a minted host admin key only the rows its recall reaches', async () => {
    expect(await nearest(hostAdminKey, true)).toEqual({ status: 200, ids: ['public'] });
  });
});
