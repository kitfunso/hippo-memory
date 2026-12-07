// A real server on a real store, on store workers or in process, for the tests that compare the two.
import { vi } from 'vitest';
import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import { closeHippoDb, getHippoDbPath, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import type { JsonValue } from '../../src/base/util/json.js';
import type { ServeOptions, ServerHandle } from '../../src/server.js';
import { serveKeyed } from './keyed-server.js';
import type { HippoStore, OptionalGroup, StoreGroups } from '../../src/base/ports/store-index.js';
import {
  type CallOptions,
  type ExecutorOptions,
  type SqliteExecutor,
} from '../../src/store/sqlite/runtime/executor.js';
import { handlesOf } from './env-global-opens.js';
import { createSqliteExecutor, workerSqliteStore } from './env-global-workers.js';
import { sqliteStoreOn } from '../../src/store/sqlite/store.js';
import { makeRoot } from './make-root.js';
import { waitFor } from './wait-for.js';
import { JOB_CLAIM, type Job } from '../../src/store/sqlite/runtime/worker-ops.js';

// SAFETY: node:sqlite's DatabaseSync is the class db.ts wraps as DatabaseSyncLike.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (path: string) => DatabaseSyncLike;
};

// Far past any test's own timeout, so a write behind a held lock can only end when the test releases the lock or stops the thread.
const LONG_WAIT_MS = 60_000;

type Cleanup = () => Promise<void> | void;
export const cleanups: Cleanup[] = [];

/** A worker store's server-thread part on `root`, whose every open refuses: where a method the op table missed
 * runs. */
export function serverThreadPart(root: string): HippoStore & StoreGroups {
  return sqliteStoreOn(handlesOf(root, { workerOnly: true }));
}

/** For a test file's afterEach: restores mocks and env, then runs the cleanups newest first. */
export async function undoAll(): Promise<void> {
  vi.restoreAllMocks();
  for (const undo of cleanups.splice(0).reverse()) await undo();
  vi.unstubAllEnvs();
}

export function removeLater(root: string): string {
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return root;
}

export function newRoot(label = 'sqlite-executor'): string {
  return removeLater(makeRoot(label));
}

// The worker-backed routes are the object routes, so a port-only store keeps that group.
const OBJECT_GROUPS: readonly OptionalGroup[] = ['objects'];

/** A server on `root`, sent its local key by any call naming no token: on the default store when `store` is absent, which is the worker-backed one. */
export async function start(
  root: string,
  store?: HippoStore,
  extra: Partial<ServeOptions> = {},
): Promise<ServerHandle> {
  vi.stubEnv('HIPPO_V1_RPS', '0');
  // These runs compare route output, so neither limiter may answer first.
  const base = { hippoRoot: root, port: 0, rateLimits: { perCaller: 'off' as const }, keep: OBJECT_GROUPS, ...extra };
  const server = await serveKeyed(store ? { ...base, store } : base);
  cleanups.push(async () => {
    await server.stop();
    await store?.close();
  });
  return server;
}

/** A second connection, as another process would hold, with the write lock taken until `release`. */
export function holdWriteLock(root: string) {
  const other = new DatabaseSync(getHippoDbPath(root));
  cleanups.push(() => {
    if (other.isOpen !== false) other.close();
  });
  other.exec('BEGIN IMMEDIATE');
  return { release: () => other.exec('COMMIT') };
}

export function holdWholeFile(root: string) {
  const other = new DatabaseSync(getHippoDbPath(root));
  cleanups.push(() => {
    if (other.isOpen !== false) other.close();
  });
  try {
    other.exec('PRAGMA locking_mode = EXCLUSIVE');
    other.exec('BEGIN EXCLUSIVE');
  } catch (err) {
    other.close();
    throw err;
  }
  return {
    release: () => {
      other.exec('COMMIT');
      other.close();
    },
  };
}

export async function lockStoreFile(root: string, executor: SqliteExecutor) {
  await executor.call('readiness.ping', [], { mode: 'write', requestId: undefined });
  executor.terminateWriter();
  while (executor.liveThreads() > 0) await new Promise((resolve) => setImmediate(resolve));
  return holdWholeFile(root);
}

export async function holdWholeFileWhenFree(root: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return holdWholeFile(root);
    } catch (err) {
      const locked = err instanceof Error && err.message.includes('database is locked');
      if (!locked || Date.now() >= deadline) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Runs `use` on a connection of the test's own, closed before it returns. */
export function onDb<T>(root: string, use: (db: DatabaseSyncLike) => T): T {
  const db = openHippoDb(root);
  try {
    return use(db);
  } finally {
    closeHippoDb(db);
  }
}

export function execOn(root: string, sql: string): void {
  onDb(root, (db) => db.exec(sql));
}

export function keyFor(
  root: string,
  tenantId: string,
  opts: { readonly role?: 'admin' | 'member'; readonly expiresAt?: string } = {},
): { keyId: string; plaintext: string } {
  return onDb(root, (db) => createApiKey(db, { tenantId, label: `executor-${tenantId}`, role: 'admin', ...opts }));
}

export const jsonHeaders = (token?: string): Record<string, string> =>
  token === undefined
    ? { 'content-type': 'application/json' }
    : { 'content-type': 'application/json', authorization: `Bearer ${token}` };

export function postText(server: ServerHandle, path: string, body: string, token?: string): Promise<Response> {
  return fetch(`${server.url}${path}`, { method: 'POST', headers: jsonHeaders(token), body });
}

export const post = (server: ServerHandle, path: string, body: JsonValue, token?: string): Promise<Response> =>
  postText(server, path, JSON.stringify(body), token);

export function get(server: ServerHandle, path: string, token?: string): Promise<Response> {
  return fetch(`${server.url}${path}`, { headers: jsonHeaders(token) });
}

export function del(server: ServerHandle, path: string, token?: string): Promise<Response> {
  return fetch(`${server.url}${path}`, { method: 'DELETE', headers: jsonHeaders(token) });
}

export async function auditFailures(server: ServerHandle): Promise<number> {
  // SAFETY: the loopback /health body carries the count as a number; the assertions on it would fail on anything else.
  const body = (await (await get(server, '/health')).json()) as { audit_write_failures: number };
  return body.audit_write_failures;
}

/** The real executor, the ops handed to it in order, and a promise that settles once an op has been handed to it a given number of times. */
export function watched(inner: SqliteExecutor) {
  const ops: string[] = [];
  const done: string[] = [];
  const checks: Array<() => void> = [];
  const notify = (): void => {
    for (const check of checks) check();
  };
  const executor: SqliteExecutor = {
    call: <T>(op: string, args: readonly unknown[], opts: CallOptions) => {
      const result = inner.call<T>(op, args, opts);
      ops.push(op);
      notify();
      const record = (): void => {
        done.push(op);
        notify();
      };
      void result.then(record, record);
      return result;
    },
    close: () => inner.close(),
    liveThreads: () => inner.liveThreads(),
    setUp: () => inner.setUp(),
    terminateWriter: () => inner.terminateWriter(),
  };
  const until = (list: readonly string[], op: string, times: number): Promise<void> =>
    new Promise((resolve) => {
      const check = (): void => {
        if (list.filter((name) => name === op).length >= times) resolve();
      };
      checks.push(check);
      check();
    });
  const sent = (op: string, times: number): Promise<void> => until(ops, op, times);
  const settled = (op: string, times: number): Promise<void> => until(done, op, times);
  return { executor, ops, sent, settled };
}

export function gated(inner: SqliteExecutor, match: (op: string, args: readonly unknown[]) => boolean) {
  let enter = (): void => {};
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  let open = (): void => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  const jobs: Array<Promise<void>> = [];
  let held = false;
  let released = false;
  let settled = false;
  const release = (): void => {
    if (released) return;
    released = true;
    open();
  };
  const executor: SqliteExecutor = {
    call: <T>(op: string, args: readonly unknown[], opts: CallOptions): Promise<T> => {
      if (held || !match(op, args)) return inner.call<T>(op, args, opts);
      held = true;
      enter();
      const run = wait.then(() => inner.call<T>(op, args, opts));
      const mark = (): void => {
        settled = true;
      };
      jobs.push(run.then(mark, mark));
      return run;
    },
    close: () => {
      release();
      return inner.close();
    },
    liveThreads: () => inner.liveThreads(),
    setUp: () => inner.setUp(),
    terminateWriter: () => inner.terminateWriter(),
  };
  const finish = async (): Promise<void> => {
    release();
    await Promise.all(jobs);
  };
  return {
    executor,
    gate: {
      entered,
      settled: () => settled,
      release,
      finish,
    },
  };
}

/** A worker-backed store whose threads wait on the write lock for as long as the test holds it. */
export function patientStore(root: string, opts: Omit<ExecutorOptions, 'globalRoot'> = {}) {
  const { executor, ops, sent, settled } = watched(createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS, ...opts }));
  return { executor, ops, sent, settled, store: workerSqliteStore(root, executor) };
}

export function gatedStore(
  root: string,
  match: (op: string, args: readonly unknown[]) => boolean,
  opts: Omit<ExecutorOptions, 'globalRoot'> = {},
) {
  const { executor, gate } = gated(createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS, ...opts }), match);
  return { executor, gate, store: workerSqliteStore(root, executor) };
}

/** What differs between two stores by construction: generated ids, key ids and secrets, clock readings, and what is computed from a clock reading. */
export function scrub(text: string, keyIds: readonly string[] = []): string {
  const withoutKeys = keyIds.reduce((soFar, keyId, index) => soFar.replaceAll(keyId, `<key ${index}>`), text);
  return withoutKeys
    .replace(/hk_[a-z0-9]{8,}(\.[a-z0-9]+)?/g, '<minted key>')
    .replace(/(sem|mem)_[0-9a-f]+/g, '<memory>')
    .replace(/\d{4}-\d\d-\d\d[T ][\d:.]+Z?/g, '<time>')
    .replace(/"next_cursor":"[^"]+"/g, '"next_cursor":"<cursor>"')
    .replace(/^strength: [\d.e-]+$/gm, 'strength: <number>')
    .replace(/"strength":[\d.e-]+/g, '"strength":"<number>"');
}

const PER_REQUEST_HEADERS = new Set(['date', 'x-request-id', 'content-length']);

export async function seen(label: string, res: Response, keyIds: readonly string[] = []) {
  const kept = [...res.headers].filter(([name]) => !PER_REQUEST_HEADERS.has(name));
  // The page cursor encodes a clock reading and a row id.
  const headers = kept.map(([name, value]) => [name, name === 'x-next-cursor' ? '<cursor>' : value]).sort();
  return { label, status: res.status, headers, body: scrub(await res.text(), keyIds) };
}

export function auditRows(root: string, keyIds: readonly string[]): string[] {
  const rows = onDb(root, (db) =>
    db.prepare('SELECT tenant_id, actor, op, target_id, metadata_json FROM audit_log ORDER BY id').all(),
  );
  return rows.map((row) => scrub(JSON.stringify(row), keyIds));
}

/** Every markdown mirror and the stats mirror under `root`, as path and text. */
export function mirrorFiles(root: string): string[] {
  const names = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(
    (name) => name.endsWith('.md') || name.endsWith('stats.json'),
  );
  return names.map((name) => scrub(`${name}\n${readFileSync(join(root, name), 'utf8')}`)).sort();
}

export function jobStarts() {
  const posted: Job[] = [];
  const realPostMessage = Worker.prototype.postMessage;
  const postSpy = vi.spyOn(Worker.prototype, 'postMessage');
  postSpy.mockImplementation((value: Job | 'stop', transferList) => {
    const target = postSpy.mock.contexts[postSpy.mock.contexts.length - 1];
    if (!(target instanceof Worker)) throw new Error('expected Worker receiver');
    if (value !== 'stop') posted.push(value);
    realPostMessage.call(target, value, transferList);
  });
  const startedNow = (match: (job: Job) => boolean): boolean => {
    const job = posted.filter(match).at(-1);
    return job?.startClaim !== undefined && Atomics.load(new Int32Array(job.startClaim), 0) === JOB_CLAIM.started;
  };
  return {
    posted,
    started: (match: (job: Job) => boolean, what: string) => waitFor(() => startedNow(match), { what }),
    restore: () => postSpy.mockRestore(),
  };
}
