import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerHandle } from '../../src/server.js';
import { readLocalKey } from '../../src/surface/server/local-key.js';
import type { VectorCandidateSpec } from '../../src/base/ports/store/vectors.js';
import { serverNearestAsk } from '../../src/surface/cli/server-nearest.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { needsHippoDb, serve } from '../_helpers/store-switch.js';
import { seedVectorRows } from '../_helpers/vector-rows.js';

const UNSCOPED: VectorCandidateSpec = { tenantId: 'default', includeSuperseded: false };
const NAMED: VectorCandidateSpec = { ...UNSCOPED, scope: { mode: 'default-deny' } };
const QUERY = [1, 0, 0];

let root: string;
let globalRoot: string;
let handle: ServerHandle;

beforeAll(async () => {
  globalRoot = makeRoot('nearest-ask-global');
  root = makeRoot('nearest-ask', { config: { embeddings: { enabled: false } } });
  seedVectorRows(root, [
    { id: 'far', tenantId: 'default', vector: [0, 1, 0] },
    { id: 'near', tenantId: 'default', vector: [1, 0.1, 0] },
  ]);
  handle = await serve({ hippoRoot: root, host: '127.0.0.1', port: 0, keep: ['vectors'] });
  const key = readLocalKey(root);
  if (key === undefined) throw new Error(`serve() wrote no key file under ${root}`);
  const warm = await fetch(`${handle.url}/v1/vectors/nearest`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ vector: QUERY, spec: NAMED }),
  });
  await warm.body?.cancel();
}, 30_000);

afterAll(async () => {
  await handle.stop();
  removeDir(root);
  removeDir(globalRoot);
});

beforeEach(() => {
  vi.stubEnv('HIPPO_HOME', globalRoot);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function nearestRequests(spy: { mock: { calls: unknown[][] } }): number {
  return spy.mock.calls.filter(([input]) => String(input).includes('/v1/vectors/nearest')).length;
}

describe('serverNearestAsk beside a running server', () => {
  it.skipIf(needsHippoDb('team'))(
    'asks with the local key and gets the nearest ids when HIPPO_API_KEY is unset',
    async () => {
      vi.stubEnv('HIPPO_API_KEY', '');
      expect(await serverNearestAsk(root)(QUERY, UNSCOPED)).toEqual(['near', 'far']);
    },
  );

  it('sends no nearest-row request for a read that names no scope when HIPPO_API_KEY is set', async () => {
    vi.stubEnv('HIPPO_API_KEY', 'ext.other-key');
    const spy = vi.spyOn(globalThis, 'fetch');
    expect(await serverNearestAsk(root)(QUERY, UNSCOPED)).toBeUndefined();
    expect(nearestRequests(spy)).toBe(0);
  });

  it('still asks the server for a read that names a scope when HIPPO_API_KEY is set', async () => {
    vi.stubEnv('HIPPO_API_KEY', 'ext.other-key');
    const spy = vi.spyOn(globalThis, 'fetch');
    expect(await serverNearestAsk(root)(QUERY, NAMED)).toBeUndefined();
    expect(nearestRequests(spy)).toBe(1);
  });
});
