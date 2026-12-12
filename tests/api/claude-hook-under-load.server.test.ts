import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { request } from 'node:http';
import { dirname, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { adminActor } from '../../src/api/index.js';
import { authCreateHookKey } from '../../src/api/auth/hook-key.js';
import { claudeHookTurn, recallPause, type ClaudeHookTurn } from '../../src/api/claude-hook.js';
import type { Context } from '../../src/api/types.js';
import { DeadlineExceededError } from '../../src/base/errors/http-errors.js';
import { SerialQueues } from '../../src/base/util/serial-queue.js';
import { SERVER_DB_WAIT_MS } from '../../src/db/index.js';
import { StoreRuntime } from '../../src/db/store-runtime.js';
import { resolveProjectIdentity } from '../../src/host/project-identity.js';
import type { SqliteExecutor } from '../../src/store/sqlite/runtime/executor.js';
import { ledgerForRequest } from '../../src/store/sqlite/runtime/worker-store.js';
import { budgetedLedger } from '../../src/surface/server/budgeted-ledger.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { createSqliteExecutor } from '../_helpers/env-global-workers.js';
import { RECALL_ON } from '../_helpers/hook-route-orders.js';
import { makeStore } from '../_helpers/make-root.js';
import { promptHookServer } from '../_helpers/prompt-hook-server.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { heldPosts, jobStarted, settled } from '../_helpers/store-call-holds.js';
import {
  cleanups,
  holdWholeFileWhenFree,
  holdWriteLock,
  newRoot,
  onDb,
  patientStore,
  start,
  undoAll,
} from '../_helpers/store-worker-server.js';

afterEach(undoAll);

const PIN = 'the pin every turn of the session needs';
const OTHER_PIN = 'the pin of a store this server does not serve';
const PROMPT = 'what does the deploy need first';
const RECALLED = 'the deploy needs a signed release tag first';
const RECALL_HEADING = '## Prompt-Relevant Memory';
const AMBIENT_READ = 'contextReads.ambientCandidates';
const QUEUE_FULL = 'the store worker has a full queue';
const LONG_RECALL_MS = 20_000;
const SHORT_RECALL_MS = 1_000;
const HASH_HELD_MS = 1_500;
const PAST_LEDGER_BUDGET_MS = 400;
const NO_REQUEST = { requestId: undefined };
const PILOT_ON = { pilot: { holdoutRateBp: 1000 } };
const MEMORY_SESSION = 's-cold';
const COLD_SESSIONS = [MEMORY_SESSION, 's-cold-a', 's-cold-b'];

type CallArgs = Parameters<SqliteExecutor['call']>;
type Before = (pool: SqliteExecutor, call: CallArgs) => void;
type After = (pool: SqliteExecutor, call: CallArgs, answer: Promise<unknown>) => void;

/** Every store worker call of the test, seen before and after it reaches its pool. */
function poolCalls(before: Before, after: After = () => {}) {
  const proto: SqliteExecutor = Object.getPrototypeOf(createSqliteExecutor(newRoot('hook-load-proto')));
  const realCall = proto.call;
  const direct = <T>(pool: SqliteExecutor, ...call: CallArgs): Promise<T> =>
    realCall.call<SqliteExecutor, CallArgs, Promise<T>>(pool, ...call);
  const onPool = <V>(value: V): value is V & SqliteExecutor =>
    value instanceof Object && Object.getPrototypeOf(value) === proto;
  const spy = vi.spyOn(proto, 'call');
  spy.mockImplementation(<T>(...call: CallArgs): Promise<T> => {
    const pool = spy.mock.contexts.at(-1);
    if (!onPool(pool)) throw new Error('expected a store executor receiver');
    before(pool, call);
    const answer = direct<T>(pool, ...call);
    after(pool, call, answer);
    return answer;
  });
  return direct;
}

describe('the HTTP prompt hook with a full reader queue', () => {
  it('gives the last free reader slot to the pins ahead of the recall, so it answers the pins', async () => {
    vi.stubEnv('HIPPO_STORE_QUEUE_MAX', '1');
    vi.stubEnv('HIPPO_PROMPT_RECALL_MS', String(LONG_RECALL_MS));
    const route = await promptHookServer('hook-load-queue', { config: RECALL_ON, pin: PIN, recalled: RECALLED });
    let homePool: SqliteExecutor | undefined;
    let armed = false;
    let freeReaders = (): void => {};
    const fillers: Promise<unknown>[] = [];
    const direct = poolCalls(
      (pool, [op]) => {
        if (op === 'base.findApiKey') homePool ??= pool;
        if (!armed || op !== AMBIENT_READ || pool !== homePool) return;
        armed = false;
        for (let i = 0; i < 3; i++) fillers.push(direct(pool, 'readiness.ping', [], { mode: 'read', ...NO_REQUEST }));
      },
      (pool, [op], answer) => {
        if (op !== AMBIENT_READ || pool !== homePool) return;
        answer.then(undefined, (err) => {
          if (String(err).includes(QUEUE_FULL)) freeReaders();
        });
      },
    );
    const warm = await route.postPrompt('warm');
    expect(warm.status, await warm.text()).toBe(200);
    if (homePool === undefined) throw new Error('the warm turn looked up no key');
    await direct(homePool, 'readiness.ping', [], { mode: 'pinned-read', ...NO_REQUEST });
    const held = heldPosts((job) => job.op === 'readiness.ping');
    freeReaders = held.release;
    armed = true;
    try {
      const res = await route.postPrompt('s-queue');
      const text = await res.text();
      expect(res.status, text).toBe(200);
      expect(text).toContain(PIN);
    } finally {
      held.release();
      await Promise.allSettled(fillers);
    }
  });
});

describe('the HTTP prompt hook with a slow store-hash read', () => {
  it('starts the recall budget only after the store-hash read, so a slow one leaves the recall in the reply', async () => {
    vi.stubEnv('HIPPO_PROMPT_RECALL_MS', String(SHORT_RECALL_MS));
    const config = { ...RECALL_ON, deliveryLedger: { enabled: true } };
    const route = await promptHookServer('hook-load-hash', { config, pin: PIN, recalled: RECALLED });
    let projectPool: SqliteExecutor | undefined;
    const direct = poolCalls((pool, [op]) => {
      if (op === 'base.continuity') projectPool ??= pool;
    });
    const warm = await route.postPrompt('warm');
    expect(warm.status, await warm.text()).toBe(200);
    if (projectPool === undefined) throw new Error('the warm turn read no task state');
    const held = heldPosts((job) => job.op === 'readiness.ping' || job.op === 'folderFiles.home');
    const busy = direct(projectPool, 'readiness.ping', [], { mode: 'pinned-read', ...NO_REQUEST });
    const release = setTimeout(held.release, HASH_HELD_MS);
    try {
      const res = await route.postPrompt('s-hash', { 'x-claude-hippo-dedupe': 'off' });
      const text = await res.text();
      expect(res.status, text).toBe(200);
      expect(text).toContain(PIN);
      expect(text).toContain(RECALL_HEADING);
    } finally {
      clearTimeout(release);
      held.release();
      await busy;
    }
  });
});

async function mintHookKey(root: string): Promise<string> {
  const ctx = apiCtx(root, 'default', adminActor('test'));
  try {
    return (await authCreateHookKey(ctx, { label: 'prompt-hook' })).plaintext;
  } finally {
    await ctx.store.close();
  }
}

/** POSTs the head at once and the body only once `beforeBody` settles, as a slow client would. */
function slowPost(url: string, key: string, body: string, beforeBody: () => Promise<void>) {
  return new Promise<{ status: number; body: string }>((settle, fail) => {
    const headers = {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
    };
    const req = request(`${url}/v1/context/prompt`, { method: 'POST', headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        text += chunk;
      });
      res.on('end', () => settle({ status: res.statusCode ?? 0, body: text }));
    });
    req.on('error', fail);
    req.flushHeaders();
    beforeBody().then(() => req.end(body), fail);
  });
}

describe('a project server whose .hippo is swapped while a prompt is in flight', () => {
  it('resolves the folder again once the body is in, and refuses the store it now names with 403', async () => {
    vi.stubEnv('HIPPO_HOME', newRoot('hook-load-swap-home'));
    const own = makeStore('hook-load-served');
    const other = makeStore('hook-load-other');
    writeEntry(own.root, { ...createMemory(PIN), pinned: true });
    writeEntry(other.root, { ...createMemory(OTHER_PIN), pinned: true });
    const hookKey = await mintHookKey(own.root);
    const server = await start(own.root);
    const servedDir = fs.realpathSync.native(own.root);
    const otherDir = fs.realpathSync.native(other.root);
    let keyRead: () => void = () => {};
    const keyLookedUp = new Promise<void>((done) => {
      keyRead = done;
    });
    poolCalls(
      () => {},
      (_pool, [op], answer) => {
        if (op === 'base.findApiKey') answer.then(keyRead, keyRead);
      },
    );
    const native = fs.realpathSync.native;
    const swaps: string[] = [];
    const swapped = (p: fs.PathLike): string => {
      const at = native(p);
      if (resolve(at) !== servedDir) return at;
      swaps.push(at);
      return otherDir;
    };
    const body = JSON.stringify({
      session_id: 's-swap',
      prompt: PROMPT,
      cwd: own.base,
      hook_event_name: 'UserPromptSubmit',
    });
    const reply = await slowPost(server.url, hookKey, body, async () => {
      await keyLookedUp;
      // SAFETY: real-path.ts calls realpathSync.native with a path alone, so only the string overload runs.
      vi.spyOn(fs.realpathSync, 'native').mockImplementation(swapped as typeof native);
    });
    expect(reply.status, reply.body).toBe(403);
    expect(reply.body).toContain('only a server on the global store');
    expect(reply.body).not.toContain(PIN);
    expect(reply.body).not.toContain(OTHER_PIN);
    expect(swaps).toHaveLength(1);
  });
});

/** Turn contexts on a worker-backed store, each with its own budgeted ledger, as the server builds one per request. */
function onWorkersWithBudgetedLedger(root: string, busyWaitMs?: number) {
  const { store } = patientStore(root, busyWaitMs === undefined ? {} : { busyWaitMs });
  cleanups.push(() => store.close());
  const ctx = apiCtx(root);
  cleanups.push(() => ctx.store.close());
  const { reach } = ctx;
  const home = reach?.ledger;
  if (reach === undefined || home === undefined) throw new Error('the store has no ledger');
  const reads = (budget: AbortSignal) => ledgerForRequest(store, { signal: budget });
  const runtime = new StoreRuntime();
  const turnCtx = (signal?: AbortSignal): Context => {
    const ledger = budgetedLedger({ books: store.ledger, reads }, runtime, false);
    return { ...ctx, store, signal, reach: { ...reach, ledger: { ...home, ledger } } };
  };
  return { turnCtx, runtime };
}

function recallTurn(root: string, sessionTurns: SerialQueues<string>, recallCtx: Context): ClaudeHookTurn {
  const cwd = dirname(root);
  return {
    stdinText: JSON.stringify({ session_id: 's-refresh', prompt: PROMPT, cwd, hook_event_name: 'UserPromptSubmit' }),
    project: resolveProjectIdentity(cwd),
    scope: null,
    recall: { on: true, budgetMs: LONG_RECALL_MS, pause: recallPause(), within: () => recallCtx },
    dedupe: true,
    sessionTurns,
  };
}

function hookEvents(root: string): string[] {
  return onDb(root, (db) => {
    // SAFETY: the SELECT reads one text column, event.
    const rows = db.prepare("SELECT event FROM token_ledger WHERE surface = 'hook' ORDER BY id").all() as {
      event: string;
    }[];
    return rows.map((row) => row.event);
  });
}

async function skipTurnUnderHeldWriter(label: string, busyWaitMs?: number, turnLeftBetween = false): Promise<string[]> {
  vi.stubEnv('HIPPO_HOME', newRoot(`${label}-home`));
  const { root } = makeStore(label, {
    config: { pinnedInject: { ...RECALL_ON.pinnedInject, refreshTurns: 1 } },
  });
  writeEntry(root, { ...createMemory(PIN), pinned: true });
  writeEntry(root, createMemory(RECALLED));
  const sessionTurns = new SerialQueues<string>();
  const first = apiCtx(root);
  try {
    expect(await claudeHookTurn(first, recallTurn(root, sessionTurns, first))).toContain(PIN);
  } finally {
    await first.store.close();
  }

  const { turnCtx, runtime } = onWorkersWithBudgetedLedger(root, busyWaitMs);
  const turn = (signal?: AbortSignal): Promise<string> => {
    const ctx = turnCtx(signal);
    return claudeHookTurn(ctx, recallTurn(root, sessionTurns, ctx));
  };
  const lock = holdWriteLock(root);
  const second = await turn();
  expect(second).not.toContain(PIN);
  expect(second).toContain(RECALL_HEADING);
  const left = new AbortController();
  const ended = turnLeftBetween ? settled(turn(left.signal)) : undefined;
  left.abort(new DeadlineExceededError('the request passed its deadline'));
  const third = turn();
  await Promise.race([third, new Promise((past) => setTimeout(past, PAST_LEDGER_BUDGET_MS))]);
  lock.release();

  if (ended !== undefined) expect(await ended).toMatchObject({ ok: false, error: expect.any(DeadlineExceededError) });
  expect(await third).toContain(PIN);
  await runtime.settle();
  return hookEvents(root);
}

describe('a hook turn that skips the pins and sends recall while the writer is busy', () => {
  it('holds the session until its skip row lands, so the next turn resends the pins refreshTurns asks for', async () => {
    expect(await skipTurnUnderHeldWriter('hook-load-refresh')).toEqual(['inject', 'skip', 'inject']);
  });

  it('resends the pins on the next turn when the skip row did not save within the server lock wait', async () => {
    expect(await skipTurnUnderHeldWriter('hook-load-lost-skip', SERVER_DB_WAIT_MS)).not.toContain('skip');
  });

  it('keeps that resend for the next turn that runs when the turn after the lost skip ended while it waited', async () => {
    expect(await skipTurnUnderHeldWriter('hook-load-lost-skip-left', SERVER_DB_WAIT_MS, true)).not.toContain('skip');
  });
});

/** Each store thread first seen after this call takes and says nothing for `ms`, as a thread still starting up would. */
function slowThreadStarts(ms: number): void {
  const readyAt = new WeakMap<Worker, number>();
  const left = (thread: Worker): number => {
    const at = readyAt.get(thread) ?? Date.now() + ms;
    readyAt.set(thread, at);
    return at - Date.now();
  };
  const realPostMessage = Worker.prototype.postMessage;
  const realEmit = Worker.prototype.emit;
  const posts = vi.spyOn(Worker.prototype, 'postMessage');
  posts.mockImplementation((value, transferList) => {
    const thread = posts.mock.contexts.at(-1);
    if (!(thread instanceof Worker)) throw new Error('expected a Worker receiver');
    const wait = value === 'stop' ? 0 : left(thread);
    if (wait <= 0) realPostMessage.call(thread, value, transferList);
    else setTimeout(() => realPostMessage.call(thread, value, transferList), wait);
  });
  const emits = vi.spyOn(Worker.prototype, 'emit');
  emits.mockImplementation((event, ...args) => {
    const thread = emits.mock.contexts.at(-1);
    if (!(thread instanceof Worker)) throw new Error('expected a Worker receiver');
    const wait = event === 'message' ? left(thread) : 0;
    if (wait <= 0) return realEmit.call(thread, event, ...args);
    setTimeout(() => realEmit.call(thread, event, ...args), wait);
    return true;
  });
}

describe('the first prompt of a memory session after the server starts', () => {
  it('answers the memories although the reader thread starts slower than the arm budget', async () => {
    const route = await promptHookServer('hook-load-cold', { config: PILOT_ON, pin: PIN, recalled: RECALLED });
    slowThreadStarts(PAST_LEDGER_BUDGET_MS);
    const res = await route.postPrompt(MEMORY_SESSION);
    const text = await res.text();
    expect(res.status, text).toBe(200);
    expect(text).toContain(PIN);
  });

  it('answers the memories of three sessions whose first prompts reach a cold reader pool at once', async () => {
    const route = await promptHookServer('hook-load-cold-three', { config: PILOT_ON, pin: PIN, recalled: RECALLED });
    slowThreadStarts(PAST_LEDGER_BUDGET_MS);
    const replies = await Promise.all(
      COLD_SESSIONS.map(async (id) => {
        const res = await route.postPrompt(id);
        return { status: res.status, pins: (await res.text()).includes(PIN) };
      }),
    );
    expect(replies).toEqual(COLD_SESSIONS.map(() => ({ status: 200, pins: true })));
  });

  it('still sends nothing when the arm read itself runs past its budget on a running reader', async () => {
    const route = await promptHookServer('hook-load-late-arm', { config: PILOT_ON, pin: PIN, recalled: RECALLED });
    const warm = await route.postPrompt('warm');
    expect(warm.status, await warm.text()).toBe(200);
    const held = heldPosts((job) => job.op === 'ledger.pilotArm');
    const release = setTimeout(held.release, PAST_LEDGER_BUDGET_MS);
    try {
      const res = await route.postPrompt(MEMORY_SESSION);
      expect({ status: res.status, body: await res.text() }).toEqual({ status: 204, body: '' });
    } finally {
      clearTimeout(release);
      held.release();
    }
  });
});

describe('a pilot arm read queued on the one reader thread that is up', () => {
  it('waits for the thread that replaces that reader to start before its budget starts', async () => {
    const { root } = makeStore('hook-load-arm-replaced');
    const { executor, store, sent } = patientStore(root, { readOnly: true });
    cleanups.push(() => store.close());
    await executor.readerUp();
    const lock = await holdWholeFileWhenFree(root);
    const recall = new AbortController();
    const recallStarted = jobStarted('readiness.ping');
    const heldRecall = settled(
      executor.call('readiness.ping', [], { mode: 'read', ...NO_REQUEST, signal: recall.signal }),
    );
    await recallStarted;
    const reads = (budget: AbortSignal) => ledgerForRequest(store, { signal: budget });
    const ledgers = { books: store.ledger, reads, readerUp: () => executor.readerUp() };
    const arm = budgetedLedger(ledgers, new StoreRuntime(), true).pilotArm(
      'default',
      MEMORY_SESSION,
      PILOT_ON.pilot.holdoutRateBp,
      {
        write: false,
      },
    );
    await sent('ledger.pilotArm', 1);
    slowThreadStarts(PAST_LEDGER_BUDGET_MS);
    recall.abort(new Error('the recall was stopped'));
    lock.release();
    expect(await arm).toBe('hippo');
    expect(await heldRecall).toMatchObject({ ok: false });
  });
});
