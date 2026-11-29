import { afterEach, beforeEach, describe, expect, it, onTestFailed } from 'vitest';
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { appendAuditEvents } from '../../src/store/sqlite/audit/audit.js';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import { HIPPO_BIN } from '../_helpers/hippo-bin.js';
import { makeStore } from '../_helpers/make-root.js';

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

function startServe(): Promise<Served> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HIPPO_HOME: join(workspace, 'global-hippo'),
      HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
    };
    delete env.HIPPO_API_KEY;
    const child = spawn(process.execPath, [HIPPO_BIN, 'serve', '--port', '0'], {
      cwd: workspace,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const exited = new Promise<void>((done) => child.once('exit', () => done()));
    const stop = async (): Promise<void> => {
      child.kill('SIGKILL');
      await exited;
      rmSync(join(workspace, '.hippo', 'server.pid'), { force: true });
    };
    stops.push(stop);
    let stdout = '';
    let stderr = '';
    onTestFailed(() => {
      console.error(`stdout=${stdout} stderr=${stderr}`);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      const url = /listening on (\S+) /.exec(stdout)?.[1];
      if (url !== undefined && stdout.includes('press Ctrl+C to stop')) resolve({ url, stop });
    });
    child.once('exit', (code) => {
      reject(new Error(`hippo serve exited early (code=${code}). stdout=${stdout} stderr=${stderr}`));
    });
  });
}

async function readAudit(server: Served, cursor?: string): Promise<Read> {
  const query = cursor === undefined ? 'limit=1' : `limit=1&cursor=${encodeURIComponent(cursor)}`;
  const res = await fetch(`${server.url}/v1/audit?${query}`, { headers: { authorization: `Bearer ${key}` } });
  // SAFETY: a 200 from GET /v1/audit is the JSON array of the page's rows, each with the targetId it was written for.
  const rows = res.status === 200 ? ((await res.json()) as Array<{ targetId: string }>) : [];
  return { status: res.status, targets: rows.map((row) => row.targetId), next: res.headers.get('x-next-cursor') };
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
    const first = await startServe();
    const opened = await readAudit(first);
    expect(opened.targets).toEqual(['t3']);
    const cursor = opened.next ?? '';
    expect(cursor).not.toBe('');
    expect((await readAudit(first, cursor)).targets).toEqual(['t2']);
    await first.stop();

    const second = await startServe();
    expect((await readAudit(second, cursor)).status).toBe(400);
    expect(await walk(second)).toEqual(['t3', 't2', 't1']);
  });
});
