import { afterEach, beforeEach, describe, expect, it, onTestFailed } from 'vitest';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { appendAuditEvents } from '../../src/store/sqlite/audit/audit.js';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import { makeStore } from '../_helpers/make-root.js';
import { hippoServe } from '../_helpers/spawn-hippo.js';

const TARGETS = ['t1', 't2', 't3'];

interface Served {
  readonly url: string;
  readonly stop: () => Promise<void>;
}

interface Read {
  readonly status: number;
  readonly targets: string[];
  readonly next: string | null;
}

let workspace: string;
let key: string;
let stops: Array<() => Promise<void>>;
let outputs: Array<() => string>;

async function startServe(): Promise<Served> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HIPPO_HOME: join(workspace, 'global-hippo'),
    HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
  };
  delete env.HIPPO_API_KEY;
  const served = hippoServe(['serve', '--port', '0'], { cwd: workspace, env });
  outputs.push(served.output);
  const stop = async (): Promise<void> => {
    await served.stop();
    rmSync(join(workspace, '.hippo', 'server.pid'), { force: true });
  };
  stops.push(stop);
  return { url: await served.ready, stop };
}

function fetchAudit(server: Served, cursor?: string): Promise<Response> {
  const query = cursor === undefined ? 'limit=1' : `limit=1&cursor=${encodeURIComponent(cursor)}`;
  return fetch(`${server.url}/v1/audit?${query}`, { headers: { authorization: `Bearer ${key}` } });
}

async function readAudit(server: Served, cursor?: string): Promise<Read> {
  const res = await fetchAudit(server, cursor);
  if (res.status !== 200) {
    await res.body?.cancel();
    return { status: res.status, targets: [], next: null };
  }
  // SAFETY: a 200 from GET /v1/audit is the JSON array of the page's rows, each with the targetId it was written for.
  const rows = (await res.json()) as Array<{ targetId: string }>;
  return { status: 200, targets: rows.map((row) => row.targetId), next: res.headers.get('x-next-cursor') };
}

async function walk(server: Served): Promise<string[]> {
  const targets: string[] = [];
  let page = await readAudit(server);
  for (;;) {
    expect(page.status).toBe(200);
    targets.push(...page.targets);
    if (page.next === null) return targets;
    page = await readAudit(server, page.next);
  }
}

beforeEach(() => {
  workspace = makeStore('member-cursor-key').base;
  stops = [];
  outputs = [];
  const db = openHippoDb(join(workspace, '.hippo'));
  try {
    const minted = createApiKey(db, { tenantId: 'default', label: 'member-cursor-key', role: 'member' });
    key = minted.plaintext;
    appendAuditEvents(
      db,
      TARGETS.map((targetId) => ({
        tenantId: 'default',
        actor: `api_key:${minted.keyId}`,
        op: 'remember' as const,
        targetId,
      })),
    );
  } finally {
    closeHippoDb(db);
  }
});

afterEach(async () => {
  for (const stop of stops) await stop();
});

describe('a member audit cursor across server processes', () => {
  it('answers 400 on a second process for a cursor the first sealed, and the walk from the first page works there', async () => {
    onTestFailed(() => {
      for (const output of outputs) console.error(output());
    });
    const first = await startServe();
    const opened = await readAudit(first);
    expect(opened.targets).toEqual(['t3']);
    const cursor = opened.next ?? '';
    expect(cursor).not.toBe('');
    expect((await readAudit(first, cursor)).targets).toEqual(['t2']);
    await first.stop();

    const second = await startServe();
    const refused = await fetchAudit(second, cursor);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: 'cursor is not valid; start again from the first page' });
    expect(await walk(second)).toEqual(['t3', 't2', 't1']);
  });
});
