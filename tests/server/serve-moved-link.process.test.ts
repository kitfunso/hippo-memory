import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import type { ServerHandle } from '../../src/server.js';
import { makeRoot } from '../_helpers/make-root.js';
import { sleepRuns } from '../_helpers/sleep-runs.js';
import { needsHippoDb, serve } from '../_helpers/store-switch.js';
import { trySymlink } from '../_helpers/symlink.js';

interface AutoSleepConfig {
  readonly autoSleep: { readonly enabled: boolean; readonly threshold?: number };
}

const AUTO_SLEEP: AutoSleepConfig = { autoSleep: { enabled: true, threshold: 2 } };
const NO_AUTO_SLEEP: AutoSleepConfig = { autoSleep: { enabled: false } };
const NOTES = ['the deploy moved to friday', 'alice owns the billing service', 'bob reviews every schema change'];

const handles: ServerHandle[] = [];

beforeEach(() => {
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('HIPPO_TENANT', '');
});

afterEach(async () => {
  for (const h of handles.splice(0)) await h.stop();
  vi.unstubAllEnvs();
});

interface Moved {
  readonly started: string;
  readonly other: string;
  readonly url: string;
  readonly key: string;
}

function hostKey(root: string): string {
  const db = openHippoDb(root);
  try {
    return createApiKey(db, { tenantId: 'default', label: 'moved-link' }).plaintext;
  } finally {
    closeHippoDb(db);
  }
}

async function serveThenMoveLink(startedConfig: AutoSleepConfig, otherConfig: AutoSleepConfig): Promise<Moved | null> {
  const started = makeRoot('moved-link-started', { config: startedConfig });
  const other = makeRoot('moved-link-other', { config: otherConfig });
  const link = join(makeRoot('moved-link', { init: false }), 'store');
  if (!trySymlink(started, link, 'junction')) return null;
  const key = hostKey(started);
  const handle = await serve({ hippoRoot: link, port: 0 });
  handles.push(handle);
  unlinkSync(link);
  expect(trySymlink(other, link, 'junction')).toBe(true);
  return { started, other, url: handle.url, key };
}

async function rememberAll({ url, key }: Moved): Promise<void> {
  for (const content of NOTES) {
    const res = await fetch(`${url}/v1/memories`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ content }),
    });
    expect(res.status).toBe(200);
  }
  for (const h of handles.splice(0)) await h.stop();
}

describe.skipIf(needsHippoDb('sleep'))('a server started through a link that then points at another store', () => {
  it('reads each request config from the store it started on', async ({ skip }) => {
    const moved = await serveThenMoveLink(AUTO_SLEEP, NO_AUTO_SLEEP);
    if (moved === null) return skip('this machine cannot make a folder link');
    await rememberAll(moved);
    expect([sleepRuns(moved.started), sleepRuns(moved.other)]).toEqual([1, 0]);
  });

  it('runs its auto-sleep on the store it started on', async ({ skip }) => {
    const moved = await serveThenMoveLink(AUTO_SLEEP, AUTO_SLEEP);
    if (moved === null) return skip('this machine cannot make a folder link');
    await rememberAll(moved);
    expect([sleepRuns(moved.started), sleepRuns(moved.other)]).toEqual([1, 0]);
  });
});
