// The store workers' queue cap, a request's deadline in the queue, on a reader and on the writer, and the handler deadline, each held open by a real lock.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { STORE_BUSY_MESSAGE } from '../../src/base/ports/store.js';
import type { JsonValue } from '../../src/base/util/json.js';
import { log, type LogFields } from '../../src/base/util/log.js';
import type { AddonCall, AuthResolver, ServeOptions, ServerHandle } from '../../src/server.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { createSqliteExecutor, workerSqliteStore } from '../_helpers/env-global-workers.js';
import { makeRoot } from '../_helpers/make-root.js';
import { initTestStore } from '../_helpers/store-template.js';
import { needsHippoDb } from '../_helpers/store-switch.js';
import { serveKeyed } from '../_helpers/keyed-server.js';
import { cleanups, holdWriteLock, lockStoreFile, patientStore, undoAll } from '../_helpers/store-worker-server.js';
import { PRIVATE_DIR } from '../../src/host/private-dir.js';

const SAVE = 'objects.saveObject';
// Far past any test's own timeout, so a call behind a held lock can only end when the test releases the lock or the executor stops the thread.
const LONG_WAIT_MS = 60_000;
// Long enough that the request is on its worker before it expires; the tests wait for the expiry and never for a clock.
const SHORT_DEADLINE_MS = '400';
const PAST_DEADLINE = "past its request's deadline";

afterEach(undoAll);

const newRoot = (): string => makeRoot('store-deadlines');

/** The deadline of every request that arrives from now on; '0' turns it off. */
function deadline(ms: string): void {
  vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', ms);
}

async function start(root: string, opts: Partial<ServeOptions> = {}): Promise<ServerHandle> {
  vi.stubEnv('HIPPO_V1_RPS', '0');
  const server = await serveKeyed({ hippoRoot: root, port: 0, keep: ['objects'], ...opts });
  cleanups.push(async () => {
    await server.stop();
    await opts.store?.close();
  });
  return server;
}

/** Settles when a line holding `text` is logged at `level`; set before the request that causes it. */
function logged(level: 'warn' | 'error', text: string): Promise<void> {
  return new Promise((resolve) => {
    vi.spyOn(log, level).mockImplementation((message) => {
      if (message.includes(text)) resolve();
    });
  });
}

const LATE = 'after its deadline reply';

/** Settles with the fields of the first line holding `text` logged at `level`; set before the request that causes it. */
function loggedFields(level: 'warn' | 'trail', text: string): Promise<LogFields | undefined> {
  return new Promise((resolve) => {
    vi.spyOn(log, level).mockImplementation((message, fields) => {
      if (message.includes(text)) resolve(fields);
    });
  });
}

function columnOf(root: string, sql: string): string[] {
  const db = openHippoDb(root);
  try {
    // SAFETY: every caller's SELECT names one TEXT NOT NULL column as `value`.
    const rows = db.prepare(sql).all() as Array<{ value: string }>;
    return rows.map((row) => row.value);
  } finally {
    closeHippoDb(db);
  }
}

const claims = (root: string): string[] => columnOf(root, 'SELECT claim_text AS value FROM predictions ORDER BY id');
const auditOps = (root: string): string[] => columnOf(root, 'SELECT op AS value FROM audit_log ORDER BY id');

const JSON_TYPE = { 'content-type': 'application/json' };
const post = (server: ServerHandle, path: string, body: JsonValue): Promise<Response> =>
  fetch(`${server.url}${path}`, { method: 'POST', headers: JSON_TYPE, body: JSON.stringify(body) });
const get = (server: ServerHandle, path: string): Promise<Response> =>
  fetch(`${server.url}${path}`, { headers: JSON_TYPE });
const claim = (text: string) => ({ claim: text, classTag: 'release', estimate: 3, unit: 'days' });
const save = (server: ServerHandle, text: string): Promise<Response> => post(server, '/v1/predictions', claim(text));

interface Counts {
  readonly store_queue_refusals: number;
  readonly store_jobs_expired: number;
  readonly store_workers_replaced: number;
  readonly handler_deadlines: number;
}

async function counts(server: ServerHandle): Promise<Counts> {
  // SAFETY: the loopback /health body carries the four counts as numbers; the arithmetic on them would fail on anything else.
  return (await (await get(server, '/health')).json()) as Counts;
}

/** What a 504 of the deadline must carry: the code, the request's own id, and the sentence that says what became of the work. */
async function expectDeadlineReply(res: Response, sentence: string): Promise<void> {
  expect(res.status).toBe(504);
  expect(await res.json()).toEqual({
    error: expect.stringContaining(sentence),
    code: 'deadline_exceeded',
    requestId: res.headers.get('x-request-id'),
  });
}

async function expectBusyReply(res: Response): Promise<void> {
  expect([res.status, res.headers.get('retry-after')]).toEqual([503, '1']);
  expect(await res.json()).toEqual({ error: STORE_BUSY_MESSAGE });
}

describe("a store thread's queue", () => {
  it('refuses the call past HIPPO_STORE_QUEUE_MAX at once with the busy 503, and keeps the calls already waiting', async () => {
    const root = newRoot();
    deadline('0');
    const { store, sent } = patientStore(root, { queueMax: 2 });
    const server = await start(root, { store });
    expect((await save(server, 'warms the writer')).status).toBe(201);
    const before = await counts(server);
    const lock = holdWriteLock(root);
    const kept: Array<Promise<Response>> = [];
    for (const n of [1, 2, 3]) {
      kept.push(save(server, `kept ${n}`));
      await sent(SAVE, n + 1);
    }

    const refused = await save(server, 'refused');

    await expectBusyReply(refused);
    expect((await counts(server)).store_queue_refusals).toBe(before.store_queue_refusals + 1);
    lock.release();
    expect((await Promise.all(kept)).map((res) => res.status)).toEqual([201, 201, 201]);
    expect(claims(root)).toEqual(['warms the writer', 'kept 1', 'kept 2', 'kept 3']);
  });
});

describe("a read at its request's deadline while the lock is held", () => {
  it('answers 504, counts the expiry once, and serves the next reads', async () => {
    const root = makeRoot('store-deadlines-bare', { init: false });
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS });
    const server = await start(root, { store: workerSqliteStore(root, executor) });
    const before = await counts(server);
    mkdirSync(join(root, '.hippo'), PRIVATE_DIR);
    initTestStore(root);
    const other = await lockStoreFile(root, executor);

    deadline(SHORT_DEADLINE_MS);
    const late = await get(server, '/v1/predictions');

    await expectDeadlineReply(late, 'did not answer the read');
    deadline('0');
    other.release();
    expect((await get(server, '/v1/predictions')).status).toBe(200);
    const after = await counts(server);
    expect(after.store_jobs_expired).toBe(before.store_jobs_expired + 1);
    expect(
      (await Promise.all([get(server, '/v1/predictions'), get(server, '/v1/predictions')])).map((res) => res.status),
    ).toEqual([200, 200]);
  });
});

describe("a write still running at its request's deadline", () => {
  async function warmGraceServer(writeGraceMs = LONG_WAIT_MS) {
    const root = newRoot();
    deadline('0');
    const { store } = patientStore(root, { writeGraceMs });
    const server = await start(root, { store });
    expect((await save(server, 'warms the writer')).status).toBe(201);
    return { root, server };
  }

  it('after it may have committed: leaves the thread running and answers 504 with the outcome unknown once the grace has passed', async () => {
    const { root, server } = await warmGraceServer(1);
    const before = await counts(server);
    const lock = holdWriteLock(root);

    deadline(SHORT_DEADLINE_MS);
    const late = await get(server, '/v1/predictions/stats?class=release');

    await expectDeadlineReply(late, 'may or may not be saved');
    deadline('0');
    lock.release();
    expect((await save(server, 'on the same thread')).status).toBe(201);
    expect(auditOps(root).filter((op) => op === 'predict_baserate')).toHaveLength(1);
    const after = await counts(server);
    expect([after.store_workers_replaced, after.store_jobs_expired]).toEqual([
      before.store_workers_replaced,
      before.store_jobs_expired + 1,
    ]);
  });

  it('answers a finished /mcp tool call with its result when the write finishes within the grace', async () => {
    const { root, server } = await warmGraceServer();
    const lock = holdWriteLock(root);
    const expired = logged('warn', PAST_DEADLINE);

    deadline(SHORT_DEADLINE_MS);
    const call = post(server, '/mcp', {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'hippo_predict_baserate', arguments: { class_tag: 'release' } },
    });
    await expired;
    lock.release();
    const res = await call;

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: 7,
      result: { content: [{ text: expect.stringContaining('No closed predictions in class "release"') }] },
    });
    expect(auditOps(root).filter((op) => op === 'predict_baserate')).toHaveLength(1);
  });
});

describe('the handler deadline', () => {
  function latch() {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { gate, release };
  }

  it.skipIf(needsHippoDb('addon'))(
    'answers 504 with the request id while the handler still runs, and drops what the handler returns later',
    async () => {
      const root = newRoot();
      const { gate, release } = latch();
      const { gate: handlerDone, release: returned } = latch();
      const routes = [
        {
          path: '/v1/slow',
          handler: async () => {
            await gate;
            returned();
            return { late: true };
          },
        },
      ];
      const server = await start(root, { routes });
      const before = await counts(server);
      const errors = vi.spyOn(log, 'error').mockImplementation(() => {});
      const warns = vi.spyOn(log, 'warn').mockImplementation(() => {});
      const finished = loggedFields('trail', LATE);

      deadline(SHORT_DEADLINE_MS);
      const late = await post(server, '/v1/slow', {});

      await expectDeadlineReply(late, 'did not finish by its deadline');
      deadline('0');
      release();
      await handlerDone;
      // A write that ends late did run, so one info line says so under the id and the route of the 504's access line.
      expect(await finished).toEqual({
        requestId: late.headers.get('x-request-id'),
        method: 'POST',
        route: '/v1/slow',
      });
      const after = await counts(server);
      expect(after.handler_deadlines).toBe(before.handler_deadlines + 1);
      expect(errors.mock.calls.map((call) => call[0])).toEqual([
        expect.stringContaining('POST /v1/slow failed: the request did not finish by its deadline'),
      ]);
      expect(warns.mock.calls.filter(([message]) => message.includes(LATE))).toEqual([]);
    },
  );

  it.skipIf(needsHippoDb('addon'))(
    'aborts the signal of a handler that runs past the deadline, and not one that finishes inside it',
    async () => {
      const root = newRoot();
      const { gate, release } = latch();
      let seen = (_aborted: boolean): void => {};
      const afterGate = new Promise<boolean>((resolve) => {
        seen = resolve;
      });
      const routes = [
        {
          path: '/v1/slow',
          handler: async ({ ctx }: AddonCall) => {
            await gate;
            seen(ctx.signal?.aborted === true);
            return {};
          },
        },
        { path: '/v1/quick', handler: async ({ ctx }: AddonCall) => ({ aborted: ctx.signal?.aborted === true }) },
      ];
      const server = await start(root, { routes });
      vi.spyOn(log, 'error').mockImplementation(() => {});

      deadline(SHORT_DEADLINE_MS);
      await expectDeadlineReply(await post(server, '/v1/slow', {}), 'did not finish by its deadline');
      release();
      expect(await afterGate).toBe(true);
      const quick = await post(server, '/v1/quick', {});
      expect(await quick.json()).toEqual({ aborted: false });
    },
  );

  it.skipIf(needsHippoDb('addon'))(
    'logs one warn line when the handler fails after the 504, with the request id and the route and none of the error text',
    async () => {
      const root = newRoot();
      const { gate, release } = latch();
      const routes = [
        {
          path: '/v1/slow',
          handler: async () => {
            await gate;
            throw new RangeError('no row for private-caller-text');
          },
        },
      ];
      const server = await start(root, { routes });
      vi.spyOn(log, 'error').mockImplementation(() => {});
      const infos = vi.spyOn(log, 'trail').mockImplementation(() => {});
      const warned = vi.spyOn(log, 'warn');
      const failed = new Promise<void>((resolve) => {
        warned.mockImplementation((message) => {
          if (message.includes(LATE)) resolve();
        });
      });

      deadline(SHORT_DEADLINE_MS);
      const late = await post(server, '/v1/slow?q=private-query', {});

      await expectDeadlineReply(late, 'did not finish by its deadline');
      deadline('0');
      release();
      await failed;
      await counts(server);
      expect(warned.mock.calls.filter(([message]) => message.includes(LATE))).toEqual([
        [
          'request failed after its deadline reply',
          {
            requestId: late.headers.get('x-request-id'),
            method: 'POST',
            route: '/v1/slow',
            failureStatus: 500,
            errorClass: 'RangeError',
          },
        ],
      ]);
      expect(infos.mock.calls.filter(([message]) => message.includes(LATE))).toEqual([]);
      expect(JSON.stringify([warned.mock.calls, infos.mock.calls])).not.toContain('private-');
    },
  );

  it('says nothing when a read finishes after its 504: nothing was written', async () => {
    const root = newRoot();
    const { gate, release } = latch();
    const authResolver: AuthResolver = async () => {
      await gate;
      return { tenantId: 'default', subject: 'user-1', role: 'member' };
    };
    // The in-process store, since the workers refuse a call that arrives past its request's deadline and the read would fail.
    const server = await start(root, { store: sqliteStore(root), authResolver, authResolverTimeoutMs: LONG_WAIT_MS });
    vi.spyOn(log, 'error').mockImplementation(() => {});
    const infos = vi.spyOn(log, 'trail').mockImplementation(() => {});
    const warns = vi.spyOn(log, 'warn').mockImplementation(() => {});

    deadline(SHORT_DEADLINE_MS);
    const late = await fetch(`${server.url}/v1/predictions`, {
      headers: { ...JSON_TYPE, authorization: 'Bearer ext.reader' },
    });

    await expectDeadlineReply(late, 'did not finish by its deadline');
    deadline('0');
    release();
    // Two round trips give the late handler the turns it needs to end.
    expect((await get(server, '/v1/predictions')).status).toBe(200);
    await counts(server);
    expect([...infos.mock.calls, ...warns.mock.calls].filter(([message]) => message.includes(LATE))).toEqual([]);
  });
});

type Step = readonly [label: string, send: (server: ServerHandle) => Promise<Response>];

const STEPS: readonly Step[] = [
  ['create', (s) => save(s, 'ships in three days')],
  ['create without a claim', (s) => post(s, '/v1/predictions', { classTag: 'release' })],
  ['list', (s) => get(s, '/v1/predictions')],
  ['get', (s) => get(s, '/v1/predictions/1')],
  ['get a missing row', (s) => get(s, '/v1/predictions/99')],
  ['close', (s) => post(s, '/v1/predictions/1/close', { state: 'closed', actual: 5 })],
  ['close it again', (s) => post(s, '/v1/predictions/1/close', { state: 'closed', actual: 5 })],
  ['stats', (s) => get(s, '/v1/predictions/stats?class=release')],
];

const PER_REQUEST_HEADERS = new Set(['date', 'x-request-id', 'content-length']);

/** Every step's status, headers and body, less what differs between two stores by construction: generated ids and clock readings. */
async function replies(root: string, opts: Partial<ServeOptions> = {}) {
  const server = await start(root, opts);
  const seen = [];
  for (const [label, send] of STEPS) {
    const res = await send(server);
    const headers = [...res.headers].filter(([name]) => !PER_REQUEST_HEADERS.has(name)).sort();
    const body = (await res.text())
      .replace(/sem_[0-9a-f]+/g, '<memory>')
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>');
    seen.push({ label, status: res.status, headers, body });
  }
  return seen;
}

describe('a request that finishes inside its deadline and under the queue cap', () => {
  it('gets the same status, headers and body from the workers with the deadline on, with it off, and from the in-process store', async () => {
    const inProcessRoot = newRoot();
    const inProcess = await replies(inProcessRoot, { store: sqliteStore(inProcessRoot) });
    const withDeadline = await replies(newRoot());
    deadline('0');
    const withoutDeadline = await replies(newRoot());

    expect(withDeadline).toEqual(inProcess);
    expect(withoutDeadline).toEqual(inProcess);
    expect(withDeadline.map((reply) => reply.status)).toEqual([201, 400, 200, 200, 404, 200, 400, 200]);
  });
});
