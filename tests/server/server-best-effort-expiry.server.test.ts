import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServerHandle } from '../../src/server.js';
import type { SqliteExecutor } from '../../src/store/sqlite/runtime/executor.js';
import { createSqliteExecutor, workerSqliteStore } from '../_helpers/env-global-workers.js';
import { newRoot, start, undoAll } from '../_helpers/store-worker-server.js';

const REQUEST_DEADLINE_MS = 10_000;
const PAST_DEADLINE_MS = REQUEST_DEADLINE_MS + 1_000;
const TOKEN_WRITE = 'base.recordTokens';

type CallArgs = Parameters<SqliteExecutor['call']>;

afterEach(undoAll);

async function handlerDeadlines(server: ServerHandle): Promise<number> {
  // SAFETY: the loopback /health body carries handler_deadlines as a number; the subtraction on it would fail on anything else.
  const health = (await (await fetch(`${server.url}/health`)).json()) as { handler_deadlines: number };
  return health.handler_deadlines;
}

function heldTokenWrite() {
  const pool: SqliteExecutor = Object.getPrototypeOf(createSqliteExecutor(newRoot('token-write-proto')));
  const realCall = pool.call;
  let release: (() => void) | undefined;
  let reached: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    reached = resolve;
  });
  vi.spyOn(pool, 'call').mockImplementation(function <T>(this: SqliteExecutor, ...call: CallArgs): Promise<T> {
    if (call[0] !== TOKEN_WRITE) return realCall.call<SqliteExecutor, CallArgs, Promise<T>>(this, ...call);
    return new Promise<T>((resolve, reject) => {
      release = () => realCall.call<SqliteExecutor, CallArgs, Promise<T>>(this, ...call).then(resolve, reject);
      reached();
    });
  });
  return { held, release: () => release?.() };
}

describe('GET /v1/context at its request deadline', () => {
  it('never answers 200 after the request deadline when its token ledger write expires', async () => {
    const root = newRoot('token-write-deadline');
    const server = await start(root, workerSqliteStore(root));
    const before = await handlerDeadlines(server);
    vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', String(REQUEST_DEADLINE_MS));
    const realNow = performance.now.bind(performance);
    let shift = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => realNow() + shift);
    const tokenWrite = heldTokenWrite();
    const answered = fetch(`${server.url}/v1/context`).then(async (res) => ({
      status: res.status,
      body: await res.text(),
    }));
    await tokenWrite.held;
    shift += PAST_DEADLINE_MS;
    tokenWrite.release();
    const reply = await answered;
    vi.restoreAllMocks();
    vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', '0');
    expect({ status: reply.status, deadlines: (await handlerDeadlines(server)) - before }).toEqual({
      status: 504,
      deadlines: 1,
    });
    expect(JSON.parse(reply.body)).toMatchObject({ code: 'deadline_exceeded' });
  });
});
