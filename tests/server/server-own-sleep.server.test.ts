import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SleepOptions, SleepResult } from '../../src/api/index.js';
import type { SleepEvent } from '../../src/api/sleep/events.js';
import { OTHER_STORE_MARKER } from '../../src/db/index.js';
import { INTERNAL_ERROR_MESSAGE } from '../../src/base/errors/http-errors.js';
import { type HippoStore } from '../../src/entry/store-kit.js';
import type { ServeOptions, ServerHandle } from '../../src/server.js';
import { readLocalKey } from '../../src/surface/server/local-key.js';
import { makeRoot } from '../_helpers/make-root.js';
import { bearer, newKey, stubStore } from '../_helpers/other-store-server.js';
import { serve } from '../_helpers/store-switch.js';

const EVENT: SleepEvent = { kind: 'dormantExpired', count: 2, retentionDays: 30 };

const admin = newKey('admin');

const resultFor = (opts: SleepOptions): SleepResult => ({
  active: 3,
  removed: 0,
  mergedEpisodic: 0,
  newSemantic: 0,
  dryRun: opts.dryRun === true,
  events: [EVENT],
});

describe('serve({ sleep }) on a store the hippo.db sleep child does not serve', () => {
  let handle: ServerHandle | undefined;
  let root = '';

  afterEach(async () => {
    await handle?.stop();
    handle = undefined;
  });

  const findApiKey: HippoStore['findApiKey'] = async (keyId) => (keyId === admin.keyId ? admin.record : null);

  async function serveOn(store: HippoStore, sleep?: ServeOptions['sleep']): Promise<ServerHandle> {
    vi.stubEnv('HIPPO_TENANT', admin.record.tenantId);
    handle = await serve({
      hippoRoot: root,
      port: 0,
      rateLimits: { perCaller: 'off', perAddress: 'off' },
      store,
      ...(sleep !== undefined && { sleep }),
    });
    return handle;
  }

  async function start(sleep?: ServeOptions['sleep']): Promise<ServerHandle> {
    root = makeRoot('own-sleep', { init: false });
    writeFileSync(join(root, OTHER_STORE_MARKER), 'stub');
    return serveOn(stubStore(root, { findApiKey, async close(): Promise<void> {} }), sleep);
  }

  const postSleep = (server: ServerHandle, authorization: Record<string, string>): Promise<Response> =>
    fetch(`${server.url}/v1/sleep`, {
      method: 'POST',
      headers: { ...authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ dry_run: true }),
    });

  it('answers 500 when the sleep throws before it returns a promise, and the next sleep still runs', async () => {
    let calls = 0;
    const server = await start((_ctx, opts) => {
      calls += 1;
      if (calls === 1) throw new Error('the sleep could not start');
      return Promise.resolve(resultFor(opts));
    });

    const failed = await postSleep(server, bearer(admin));
    const failedBody: unknown = await failed.json();
    expect({ status: failed.status, body: failedBody }).toMatchObject({
      status: 500,
      body: { error: INTERNAL_ERROR_MESSAGE },
    });
    expect(JSON.stringify(failedBody)).not.toContain('the sleep could not start');
    const next = await postSleep(server, bearer(admin));

    expect(next.status).toBe(200);
    expect(calls).toBe(2);
    await expect(server.stop()).resolves.toBeUndefined();
  });

  it('refuses the local key with 403 and never runs the sleep', async () => {
    let ran = 0;
    const server = await start(async (_ctx, opts) => {
      ran += 1;
      return resultFor(opts);
    });

    const res = await postSleep(server, { authorization: `Bearer ${readLocalKey(root)}` });

    expect({ status: res.status, body: await res.json() }).toEqual({
      status: 403,
      body: { error: '/v1/sleep requires admin role' },
    });
    expect(ran).toBe(0);
  });
});
