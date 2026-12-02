// A running server keeps one store connection open, so a request's own close is never SQLite's last-connection close.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import type { ServerHandle } from '../../src/server.js';
import { needsHippoDb } from '../_helpers/store-switch.js';
import { serveKeyed } from '../_helpers/keyed-server.js';
import { createReadyProbe } from '../../src/surface/server/ready.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { makeRoot } from '../_helpers/make-root.js';
import { initTestStore } from '../_helpers/store-template.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { adminActor } from '../../src/api/index.js';
import { authCreateHookKey } from '../../src/api/auth/hook-key.js';
import { serializeEntry } from '../../src/base/memory/markdown.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function post(handle: ServerHandle, content: string, headers: Record<string, string> = {}): Promise<number> {
  const res = await fetch(`${handle.url}/v1/memories`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close', ...headers },
    body: JSON.stringify({ content, kind: 'distilled' }),
  });
  await res.text();
  return res.status;
}

async function hookKey(root: string): Promise<string> {
  const ctx = apiCtx(root, 'default', adminActor('test'));
  try {
    return (await authCreateHookKey(ctx, { label: 'prompt-hook' })).plaintext;
  } finally {
    await ctx.store.close();
  }
}

async function promptTurn(
  handle: ServerHandle,
  turn: { key: string; cwd: string; session: string },
  headers: Record<string, string> = {},
): Promise<number> {
  const res = await fetch(`${handle.url}/v1/context/prompt`, {
    method: 'POST',
    headers: { authorization: `Bearer ${turn.key}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({
      session_id: turn.session,
      cwd: turn.cwd,
      prompt: 'what next',
      hook_event_name: 'UserPromptSubmit',
    }),
  });
  await res.text();
  return res.status;
}

function writeLegacyPin(root: string, content: string): void {
  const row = { ...createMemory(content), pinned: true };
  mkdirSync(join(root, 'episodic'), { recursive: true });
  writeFileSync(join(root, 'episodic', `${row.id}.md`), serializeEntry(row));
}

function memoryRows(root: string): number {
  const db = openHippoDb(root);
  try {
    return (db.prepare('SELECT COUNT(*) AS n FROM memories').get() as { n: number }).n;
  } finally {
    closeHippoDb(db);
  }
}

// Read from SQLite, so the test holds no copy of the limit a connection outside a server gets.
function inlineCheckpointPages(root: string): number {
  const db = openHippoDb(root);
  try {
    return (db.prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint: number }).wal_autocheckpoint;
  } finally {
    closeHippoDb(db);
  }
}

describe.skipIf(needsHippoDb('lock'))('hippo serve store connection', () => {
  it('keeps the WAL between requests while running, and releases the store on stop', async () => {
    const root = makeRoot('srv-conn');
    dirs.push(root);
    const wal = join(root, 'hippo.db-wal');
    const handle = await serveKeyed({ hippoRoot: root, port: 0 });
    try {
      expect(await post(handle, 'the staging queue drains at midnight')).toBe(200);
      // Without a held connection each request's close is the last one, which checkpoints and deletes the WAL.
      expect(existsSync(wal)).toBe(true);
      expect(await post(handle, 'the release branch is cut on Thursdays')).toBe(200);
      expect(existsSync(wal)).toBe(true);
    } finally {
      await handle.stop();
    }
    expect(existsSync(wal)).toBe(false);
  });

  it('holds the store a first write creates, and never creates one on its own', async () => {
    const root = makeRoot('srv-conn-fresh', { init: false });
    dirs.push(root);
    const handle = await serveKeyed({ hippoRoot: root, port: 0 });
    try {
      expect(existsSync(join(root, 'hippo.db'))).toBe(false);
      expect(await post(handle, 'the staging queue drains at midnight')).toBe(200);
      expect(await post(handle, 'the release branch is cut on Thursdays')).toBe(200);
      expect(existsSync(join(root, 'hippo.db-wal'))).toBe(true);
    } finally {
      await handle.stop();
    }
  });

  it('checks a read-only prompt turn key on the sealed reader, and holds no store made after start', async () => {
    const root = makeRoot('srv-conn-ro', { init: false });
    const cwd = makeRoot('srv-conn-ro-cwd', { init: false });
    dirs.push(root, cwd);
    vi.stubEnv('HIPPO_HOME', root);
    const handle = await serveKeyed({ hippoRoot: root, port: 0 });
    try {
      initTestStore(root);
      const key = await hookKey(root);
      const statuses: number[] = [];
      for (const session of ['ro-1', 'ro-2']) {
        statuses.push(await promptTurn(handle, { key, cwd, session }, { 'x-hippo-read-only': '1' }));
      }
      expect(statuses).toEqual([204, 204]);
      expect(['-wal', '-shm'].map((end) => existsSync(join(root, `hippo.db${end}`)))).toEqual([false, false]);
    } finally {
      await handle.stop();
    }
  });

  it('runs a HIPPO_READ_ONLY server prompt turn sealed, and holds no store made after start', async () => {
    const root = makeRoot('srv-conn-env-ro', { init: false });
    const cwd = makeRoot('srv-conn-env-ro-cwd', { init: false });
    dirs.push(root, cwd);
    vi.stubEnv('HIPPO_HOME', root);
    const handle = await serveKeyed({ hippoRoot: root, port: 0 });
    try {
      initTestStore(root);
      const key = await hookKey(root);
      vi.stubEnv('HIPPO_READ_ONLY', '1');
      const statuses = [await promptTurn(handle, { key, cwd, session: 'env-1' })];
      statuses.push(await promptTurn(handle, { key, cwd, session: 'env-2' }));
      expect(statuses).toEqual([204, 204]);
      expect(['-wal', '-shm'].map((end) => existsSync(join(root, `hippo.db${end}`)))).toEqual([false, false]);
    } finally {
      await handle.stop();
    }
  });

  it('holds no store made after start for a read-only prompt turn the rate limit refuses', async () => {
    const root = makeRoot('srv-conn-ro-429', { init: false });
    const cwd = makeRoot('srv-conn-ro-429-cwd', { init: false });
    dirs.push(root, cwd);
    vi.stubEnv('HIPPO_HOME', root);
    const rateLimits = { perAddress: { ratePerSec: 0.001, burst: 1 } };
    const handle = await serveKeyed({ hippoRoot: root, port: 0, rateLimits });
    try {
      initTestStore(root);
      const key = await hookKey(root);
      const statuses: number[] = [];
      for (const session of ['rl-1', 'rl-2']) {
        statuses.push(await promptTurn(handle, { key, cwd, session }, { 'x-hippo-read-only': '1' }));
      }
      expect(statuses).toEqual([204, 429]);
      expect(['-wal', '-shm'].map((end) => existsSync(join(root, `hippo.db${end}`)))).toEqual([false, false]);
    } finally {
      await handle.stop();
    }
  });

  it('holds a store made after start by writes that carry x-hippo-read-only, a header only the prompt route reads', async () => {
    const root = makeRoot('srv-conn-ro-write', { init: false });
    const other = makeRoot('srv-conn-ro-write-limit');
    dirs.push(root, other);
    const inlineLimit = inlineCheckpointPages(other);
    const filler = 'x'.repeat(inlineLimit * 160);
    const handle = await serveKeyed({ hippoRoot: root, port: 0, rateLimits: { perAddress: 'off' } });
    try {
      for (let n = 0; n < 16; n++) {
        expect(await post(handle, `runbook step ${n} ${filler}`, { 'x-hippo-read-only': '1' })).toBe(200);
      }
      expect(statSync(join(root, 'hippo.db-wal')).size / 4096).toBeGreaterThan(2 * inlineLimit);
    } finally {
      await handle.stop();
    }
  });

  it('looks up a prompt turn key without setting up the store, and sets it up once the key is accepted', async () => {
    const root = makeRoot('srv-conn-key', { init: false });
    const cwd = makeRoot('srv-conn-key-cwd', { init: false });
    dirs.push(root, cwd);
    vi.stubEnv('HIPPO_HOME', root);
    const handle = await serveKeyed({ hippoRoot: root, port: 0 });
    try {
      initTestStore(root);
      const key = await hookKey(root);
      writeLegacyPin(root, 'the legacy markdown pin');
      const wrong = `${key.slice(0, -1)}${key.endsWith('a') ? 'b' : 'a'}`;
      const refused = await promptTurn(handle, { key: wrong, cwd, session: 'key-1' });
      const before = memoryRows(root);
      const accepted = await promptTurn(handle, { key, cwd, session: 'key-2' });
      const seen = { refused, before, accepted, after: memoryRows(root) };
      expect(seen).toEqual({ refused: 401, before: 0, accepted: 200, after: 1 });
    } finally {
      await handle.stop();
    }
  });

  it('checkpoints the WAL away from request commits, and gives the inline limit back on stop', async () => {
    const root = makeRoot('srv-conn-ckpt');
    dirs.push(root);
    const db = join(root, 'hippo.db');
    const inlineLimit = inlineCheckpointPages(root);
    // Sized so 16 posts, each also indexed by the trigram table, write over twice the inline limit's pages and under 4,000.
    const filler = 'x'.repeat(inlineLimit * 160);
    const handle = await serveKeyed({ hippoRoot: root, port: 0, rateLimits: { perAddress: 'off' } });
    try {
      const before = readFileSync(db);
      // Too few responses for a background checkpoint to be due, so a changed hippo.db could only come from a request's own commit.
      for (let n = 0; n < 16; n++) expect(await post(handle, `runbook step ${n} ${filler}`)).toBe(200);
      expect(statSync(`${db}-wal`).size / 4096).toBeGreaterThan(2 * inlineLimit);
      expect(readFileSync(db).equals(before)).toBe(true);
      for (let n = 16; n < 80; n++) expect(await post(handle, `runbook step ${n}`)).toBe(200);
      await expect.poll(() => readFileSync(db).equals(before), { timeout: 20_000 }).toBe(false);
    } finally {
      await handle.stop();
    }
    expect(existsSync(`${db}-wal`)).toBe(false);
    expect(inlineCheckpointPages(root)).toBe(inlineLimit);
  });

  it('stops waiting for a locked store after the server lock wait, instead of stalling the event loop until the lock goes', async () => {
    const root = makeRoot('srv-conn-locked');
    dirs.push(root);
    // Another process holds an exclusive lock until it is killed; in rollback-journal mode that blocks the journal-mode switch every open makes.
    const script = join(root, 'hold-lock.mjs');
    writeFileSync(
      script,
      [
        "import { DatabaseSync } from 'node:sqlite';",
        'const db = new DatabaseSync(process.argv[2]);',
        "db.exec('PRAGMA journal_mode = DELETE');",
        "db.exec('BEGIN EXCLUSIVE');",
        "console.log('locked');",
        'process.stdin.resume();',
      ].join('\n'),
    );
    const holder = spawn(process.execPath, ['--no-warnings', script, join(root, 'hippo.db')], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let handle: ServerHandle | undefined;
    try {
      await new Promise<void>((ok) => holder.stdout.once('data', () => ok()));
      handle = await serveKeyed({ hippoRoot: root, port: 0 });
      // The lock is still held, so only an open that gave up early can have logged this by now.
      const gaveUp = stderrSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.includes('could not hold a store connection'));
      expect(gaveUp).toHaveLength(1);
      expect(holder.exitCode).toBeNull();
    } finally {
      stderrSpy.mockRestore();
      const gone = new Promise((ok) => holder.once('exit', ok));
      holder.kill();
      await gone;
      await handle?.stop();
    }
  });
});

describe('GET /ready', () => {
  async function ready(handle: ServerHandle, method = 'GET'): Promise<{ status: number; body: string }> {
    const res = await fetch(`${handle.url}/ready`, { method, headers: { connection: 'close' } });
    return { status: res.status, body: await res.text() };
  }

  it.skipIf(needsHippoDb('db'))(
    'answers 200 once the served store answers a read, and never creates a store to find out',
    async () => {
      const root = makeRoot('srv-ready', { init: false });
      dirs.push(root);
      const handle = await serveKeyed({ hippoRoot: root, port: 0 });
      try {
        expect(await ready(handle)).toEqual({ status: 200, body: '{"ok":true}' });
        expect(existsSync(join(root, 'hippo.db'))).toBe(false);
        expect(await post(handle, 'the staging queue drains at midnight')).toBe(200);
        expect(await ready(handle)).toEqual({ status: 200, body: '{"ok":true}' });
        expect((await ready(handle, 'POST')).status).toBe(404);
      } finally {
        await handle.stop();
      }
    },
  );

  it('runs one store read for any number of calls in the window, and a broken store flips the answer after it', async () => {
    const root = makeRoot('srv-ready-window');
    dirs.push(root);
    const store = sqliteStore(root);
    const real = store.readiness!;
    const WINDOW_MS = 1000;
    let reads = 0;
    let clock = 5_000;
    const probe = createReadyProbe(
      {
        ping: () => {
          reads += 1;
          return real.ping();
        },
      },
      () => clock,
    );
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const first = await Promise.all(Array.from({ length: 50 }, () => probe()));
      expect(first.every(Boolean)).toBe(true);
      expect(reads).toBe(1);
      writeFileSync(join(root, 'hippo.db'), 'this file is not a database. '.repeat(400));
      clock += WINDOW_MS - 1;
      expect(await probe()).toBe(true);
      expect(reads).toBe(1);
      clock += 1;
      const after = await Promise.all(Array.from({ length: 50 }, () => probe()));
      expect(after.some(Boolean)).toBe(false);
      expect(reads).toBe(2);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('answers 200 with store "unchecked" for a served store that has no readiness group', async () => {
    const root = makeRoot('srv-ready-unchecked');
    dirs.push(root);
    const handle = await serveKeyed({
      hippoRoot: root,
      port: 0,
      store: { ...sqliteStore(root), readiness: undefined },
    });
    try {
      expect(await ready(handle)).toEqual({ status: 200, body: '{"ok":true,"store":"unchecked"}' });
    } finally {
      await handle.stop();
    }
  });

  it.skipIf(needsHippoDb('db'))(
    'answers 503 store_unavailable and warns with the error class when hippo.db is not a database, while /health stays 200',
    async () => {
      const root = makeRoot('srv-ready-broken', { init: false });
      dirs.push(root);
      writeFileSync(join(root, 'hippo.db'), 'this file is not a database. '.repeat(400));
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const handle = await serveKeyed({ hippoRoot: root, port: 0 });
      try {
        expect(await ready(handle)).toEqual({ status: 503, body: '{"ok":false,"error":"store_unavailable"}' });
        const warned = stderrSpy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('GET /ready'));
        expect(warned).toHaveLength(1);
        expect(warned[0]).toMatch(
          /^\[hippo\] warn: GET \/ready: the store did not answer: .* ts=\S+ requestId=\S+ errorClass=\w+ stack=\S/,
        );
        expect((await fetch(`${handle.url}/health`)).status).toBe(200);
      } finally {
        stderrSpy.mockRestore();
        await handle.stop();
      }
    },
  );
});
