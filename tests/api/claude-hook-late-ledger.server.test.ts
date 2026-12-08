import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { claudeHookTurn, recallPause, type ClaudeHookTurn } from '../../src/api/claude-hook.js';
import { adminActor } from '../../src/api/index.js';
import type { Context } from '../../src/api/types.js';
import { DeadlineExceededError } from '../../src/base/errors/http-errors.js';
import { RequestDeadline } from '../../src/base/util/request-scope.js';
import { SerialQueues } from '../../src/base/util/serial-queue.js';
import { SERVER_DB_WAIT_MS } from '../../src/db/index.js';
import { StoreRuntime } from '../../src/db/store-runtime.js';
import { loadConfig } from '../../src/host/config-file.js';
import { resolveProjectIdentity } from '../../src/host/project-identity.js';
import type { SqliteExecutor } from '../../src/store/sqlite/runtime/executor.js';
import { workerCounts } from '../../src/store/sqlite/runtime/executor-counts.js';
import { ledgerForRequest, storeForRequest } from '../../src/store/sqlite/runtime/worker-store.js';
import { budgetedLedger } from '../../src/surface/server/budgeted-ledger.js';
import { apiCtx, testReach } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { testInfra } from '../_helpers/infra.js';
import {
  hookHealth,
  isRecallArgs,
  promptHookServer,
  promptWithDeadline,
  startRawPrompt,
} from '../_helpers/prompt-hook-server.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { heldPosts, jobPosted, jobStarted } from '../_helpers/store-call-holds.js';
import {
  orderRoute,
  routeOrder,
  stalledLedgerRead,
  stalledLedgerReadAtDeadline,
  startedReadAtDeadline,
} from '../_helpers/hook-route-orders.js';
import { waitFor } from '../_helpers/wait-for.js';
import {
  cleanups,
  execOn,
  gatedStore,
  holdWholeFile,
  holdWholeFileWhenFree,
  jobStarts,
  newRoot,
  onDb,
  patientStore,
  undoAll,
} from '../_helpers/store-worker-server.js';

afterEach(undoAll);

const PIN = 'the pin the first turn of the session sent';
const PAST_LEDGER_BUDGET_MS = 400;

function turnOf(root: string, sessionTurns: SerialQueues<string>): ClaudeHookTurn {
  const cwd = dirname(root);
  return {
    stdinText: JSON.stringify({ session_id: 's-late', prompt: 'what next', cwd, hook_event_name: 'UserPromptSubmit' }),
    project: resolveProjectIdentity(cwd),
    scope: null,
    recall: { on: false, budgetMs: 4000, pause: recallPause(), within: () => apiCtx(root) },
    dedupe: true,
    sessionTurns,
  };
}

function onWorkersWithBudgetedLedger(root: string, runtime: StoreRuntime): Context {
  const { store } = patientStore(root);
  cleanups.push(() => store.close());
  const ctx = apiCtx(root);
  const { reach } = ctx;
  if (reach?.ledger === undefined) throw new Error('the store has no ledger');
  const reads = (budget: AbortSignal) => ledgerForRequest(store, { signal: budget });
  const ledger = budgetedLedger({ books: store.ledger, reads }, runtime, false);
  return { ...ctx, store, reach: { ...reach, ledger: { ...reach.ledger, ledger } } };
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

describe('a hook turn whose early ledger lookup ran out of time', () => {
  it('looks again when it decides, so unchanged pins are not sent and booked twice', async () => {
    vi.stubEnv('HIPPO_HOME', newRoot('hook-late-ledger-home'));
    const root = newRoot('hook-late-ledger');
    writeEntry(root, { ...createMemory(PIN), pinned: true });
    const sessionTurns = new SerialQueues<string>();
    const first = apiCtx(root);
    expect(await claudeHookTurn(first, turnOf(root, sessionTurns))).toContain(PIN);
    await first.store.close();

    const runtime = new StoreRuntime();
    const ctx = onWorkersWithBudgetedLedger(root, runtime);
    const held = holdWholeFile(root);
    const second = claudeHookTurn(ctx, turnOf(root, sessionTurns));
    setTimeout(held.release, PAST_LEDGER_BUDGET_MS);

    expect(await second).not.toContain(PIN);
    await runtime.settle();
    expect(hookEvents(root)).toEqual(['inject', 'skip']);
  });
});

const RECALL_HEADING = '## Prompt-Relevant Memory';
const RECALL_PIN = 'the pin a worker deadline keeps';
const RECALLED = 'the deploy needs a signed release tag first';
const LATE_RECALL = 'prompt recall missed its deadline';
const RECALL_FAILED = 'prompt recall failed';
const RECALL_BUDGET_MS = 20_000;
const HELD_READ_DEADLINE_MS = 2_000;
const SERVER_HELD_READ_DEADLINE_MS = SERVER_DB_WAIT_MS - 50;
const SHORTER_THAN_LEDGER_BUDGET_MS = 100;
const LEDGER_STOPPED_AT_BUDGET = 'prompt hook ledger read stopped: it ran past its budget';
const READ_LATE = 'the store did not answer the read';
const WORKER_STOPPED_LEDGER_READ = "read worker stopped 'ledger.lastSent' because its caller aborted it";
const RECALL_ON = { pinnedInject: { promptRecall: true, promptRecallThreshold: 0.1, promptRecallMinShared: 1 } };
const PILOT_ON = { ...RECALL_ON, pilot: { holdoutRateBp: 1 } };

function captureStderr(): string[] {
  const lines: string[] = [];
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  onTestFinished(() => stderr.mockRestore());
  return lines;
}

function promptStdin(root: string, sessionId: string): string {
  return JSON.stringify({
    session_id: sessionId,
    prompt: 'what does the deploy need first',
    cwd: dirname(root),
    hook_event_name: 'UserPromptSubmit',
  });
}

function workerCtx(root: string, store: Context['store']): Context {
  return {
    tenantId: 'default',
    actor: adminActor('test'),
    store,
    reach: testReach(root, store),
    config: loadConfig(root),
    infra: testInfra(),
  };
}

function seedRecallRoot(label: string): string {
  const root = newRoot(label);
  writeFileSync(join(root, 'config.json'), JSON.stringify(RECALL_ON));
  writeEntry(root, { ...createMemory(RECALL_PIN), pinned: true });
  writeEntry(root, createMemory(RECALLED));
  return root;
}

async function warmExecutor(executor: SqliteExecutor, close: () => Promise<void>): Promise<void> {
  cleanups.push(close);
  await executor.setUp();
  executor.terminateWriter();
  while (executor.liveThreads() > 0) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function workerAfterSetup(root: string) {
  const built = patientStore(root);
  await warmExecutor(built.executor, () => built.store.close());
  return built;
}

function releaseOnce(fn: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    fn();
  };
}

async function warmRecallWorker(label: string) {
  const root = seedRecallRoot(label);
  const built = await workerAfterSetup(root);
  await built.store.readiness.ping();
  return { root, ...built };
}

async function warmGatedRecallWorker(label: string, match: (op: string, args: readonly unknown[]) => boolean) {
  const root = seedRecallRoot(label);
  const built = gatedStore(root, match);
  await warmExecutor(built.executor, () => built.store.close());
  await built.store.readiness.ping();
  return { root, ...built };
}

function orderOf(order: string[]) {
  return (op: string, args: readonly unknown[]): boolean => {
    if (op === 'contextReads.ambientCandidates') order.push(isRecallArgs(args) ? 'recall' : 'pins');
    return false;
  };
}

async function promptRoute(label: string) {
  vi.stubEnv('HIPPO_PROMPT_RECALL_MS', String(RECALL_BUDGET_MS));
  const route = await promptHookServer(label, { config: RECALL_ON, pin: RECALL_PIN, recalled: RECALLED });
  const { server, headers, postPrompt } = route;
  await fetch(`${server.url}/ready`);
  const realSetTimeout = globalThis.setTimeout;
  const idleTimerSpy = vi
    .spyOn(globalThis, 'setTimeout')
    .mockImplementation((callback, delay) => realSetTimeout(callback, delay === 30 * 60_000 ? 10 : delay));
  let held: Awaited<ReturnType<typeof holdWholeFileWhenFree>>;
  try {
    const warm = await postPrompt(`${label}-warm`);
    expect(warm.status, await warm.text()).toBe(200);
    held = await holdWholeFileWhenFree(route.root);
  } finally {
    idleTimerSpy.mockRestore();
  }
  const warmAuth = await fetch(`${server.url}/v1/context/prompt`, {
    method: 'POST',
    headers,
    body: '{}',
  });
  expect(warmAuth.status).toBe(400);
  return { ...route, release: releaseOnce(held.release), entered: jobPosted, started: jobStarted };
}

describe('the ledger a budgeted read binds', () => {
  it('rebinds the ledger group alone and touches no other member of the store', async () => {
    const root = newRoot('hook-ledger-only');
    const { store } = patientStore(root);
    cleanups.push(() => store.close());
    const touched: string[] = [];
    for (const key of Object.keys(store)) {
      if (key === 'ledger') continue;
      const member = Object.getOwnPropertyDescriptor(store, key)?.value;
      Object.defineProperty(store, key, {
        get: () => {
          touched.push(key);
          return member;
        },
        enumerable: true,
        configurable: true,
      });
    }
    const limits = { signal: new AbortController().signal };
    const ledger = ledgerForRequest(store, limits);
    expect(touched).toEqual([]);
    expect(Object.keys(ledger).sort()).toEqual(Object.keys(store.ledger).sort());
    expect(ledger.lastSent).not.toBe(store.ledger.lastSent);
    storeForRequest(store, limits);
    expect(touched.length).toBeGreaterThan(0);
  });
});

describe('claudeHookTurn recall and shared task-state read on workers', () => {
  it('sends the pins read before the recall read on the local and the global store', async () => {
    vi.stubEnv('HIPPO_LOG', 'warn');
    const localOrder: string[] = [];
    const globalOrder: string[] = [];
    const home = await warmGatedRecallWorker('hook-worker-a1-home', orderOf(globalOrder));
    vi.stubEnv('HIPPO_HOME', home.root);
    const { root, store, gate } = await warmGatedRecallWorker('hook-worker-a1', orderOf(localOrder));
    const local = workerCtx(root, store);
    const { reach } = local;
    if (reach === undefined) throw new Error('the project store has no reach');
    const global = { root: home.root, store: home.store, config: loadConfig(home.root) };
    const ctx: Context = { ...local, reach: { ...reach, global } };
    const turn: ClaudeHookTurn = {
      stdinText: promptStdin(root, 's-a1'),
      project: resolveProjectIdentity(dirname(root)),
      scope: null,
      recall: {
        on: true,
        budgetMs: RECALL_BUDGET_MS,
        pause: recallPause(),
        within: (limits) => ({ ...ctx, store: storeForRequest(store, limits) }),
      },
      dedupe: false,
    };
    try {
      const text = await claudeHookTurn(ctx, turn);
      expect(text).toContain(RECALL_PIN);
      expect(localOrder[0]).toBe('pins');
      expect(globalOrder[0]).toBe('pins');
      expect(localOrder).toContain('recall');
      expect(globalOrder).toContain('recall');
    } finally {
      await gate.finish();
      await home.gate.finish();
    }
  });

  it('delivers the pins block and pauses recall when recall budget expires during a held read', async () => {
    vi.stubEnv('HIPPO_HOME', newRoot('hook-worker-b1-home'));
    vi.stubEnv('HIPPO_LOG', 'warn');
    const root = newRoot('hook-worker-b1');
    writeFileSync(join(root, 'config.json'), JSON.stringify(RECALL_ON));
    writeEntry(root, { ...createMemory(RECALL_PIN), pinned: true });
    writeEntry(root, createMemory(RECALLED));
    const { sent, store } = await workerAfterSetup(root);
    const ctx = workerCtx(root, store);
    const pause = recallPause();
    const stderr = captureStderr();
    const held = holdWholeFile(root);
    const release = releaseOnce(held.release);
    const turn: ClaudeHookTurn = {
      stdinText: promptStdin(root, 's-b1'),
      project: resolveProjectIdentity(dirname(root)),
      scope: null,
      recall: {
        on: true,
        budgetMs: 60,
        pause,
        within: (limits) => ({ ...ctx, store: storeForRequest(store, limits) }),
      },
      dedupe: false,
    };
    const pending = claudeHookTurn(ctx, turn);
    const settled = Promise.allSettled([pending]);
    try {
      await sent('base.continuity', 1);
      await new Promise((resolve) => setTimeout(resolve, 120));
    } finally {
      release();
    }
    await settled;
    const text = await pending;
    expect(text).toContain(RECALL_PIN);
    expect(text).not.toContain(RECALL_HEADING);
    expect(pause.paused(Date.now())).toBe(true);
    expect(stderr.filter((line) => line.includes(LATE_RECALL))).toHaveLength(1);
  });

  it('does not pause recall when a shorter request deadline expires during the shared worker read', async () => {
    vi.stubEnv('HIPPO_HOME', newRoot('hook-worker-b2-home'));
    vi.stubEnv('HIPPO_LOG', 'warn');
    const root = newRoot('hook-worker-b2');
    writeFileSync(join(root, 'config.json'), JSON.stringify(RECALL_ON));
    writeEntry(root, { ...createMemory(RECALL_PIN), pinned: true });
    writeEntry(root, createMemory(RECALLED));
    const { store } = await workerAfterSetup(root);
    const reqStore = storeForRequest(store, { deadline: new RequestDeadline(HELD_READ_DEADLINE_MS) });
    const ctx = workerCtx(root, reqStore);
    const pause = recallPause();
    const stderr = captureStderr();
    const held = holdWholeFile(root);
    const release = releaseOnce(held.release);
    const turn: ClaudeHookTurn = {
      stdinText: promptStdin(root, 's-b2'),
      project: resolveProjectIdentity(dirname(root)),
      scope: null,
      recall: {
        on: true,
        budgetMs: RECALL_BUDGET_MS,
        pause,
        within: (limits) => ({ ...ctx, store: storeForRequest(store, limits) }),
      },
      dedupe: false,
    };
    try {
      await expect(claudeHookTurn(ctx, turn)).rejects.toThrow(DeadlineExceededError);
    } finally {
      release();
    }
    expect(pause.paused(Date.now())).toBe(false);
    expect(stderr.filter((line) => line.includes(RECALL_FAILED))).toEqual([]);
    expect(stderr.filter((line) => line.includes(LATE_RECALL))).toEqual([]);

    const unblocked = workerCtx(root, store);
    const after = await claudeHookTurn(unblocked, {
      ...turn,
      stdinText: promptStdin(root, 's-b2-next'),
      recall: {
        ...turn.recall,
        within: (limits) => ({ ...unblocked, store: storeForRequest(store, limits) }),
      },
    });
    expect(after).toContain(RECALL_PIN);
    expect(after).toContain(RECALL_HEADING);
  });

  it('stops the running recall read when pins fail, so a retry on the same store gets recall', async () => {
    vi.stubEnv('HIPPO_HOME', newRoot('hook-worker-b3-home'));
    vi.stubEnv('HIPPO_LOG', 'warn');
    const pins = await warmGatedRecallWorker(
      'hook-worker-b3-pins',
      (op, args) => op === 'contextReads.ambientCandidates' && !isRecallArgs(args),
    );
    const heldRoot = seedRecallRoot('hook-worker-b3-held');
    const held = await workerAfterSetup(heldRoot);
    const lock = holdWholeFile(heldRoot);
    const unlock = releaseOnce(lock.release);
    const sessionTurns = new SerialQueues<string>();
    const ctx = workerCtx(pins.root, pins.store);
    const pause = recallPause();
    const stderr = captureStderr();
    const turn: ClaudeHookTurn = {
      stdinText: promptStdin(pins.root, 's-b3'),
      project: resolveProjectIdentity(dirname(pins.root)),
      scope: null,
      recall: {
        on: true,
        budgetMs: RECALL_BUDGET_MS,
        pause,
        within: (limits) => ({ ...ctx, store: storeForRequest(held.store, limits) }),
      },
      dedupe: false,
      sessionTurns,
    };
    const jobs = jobStarts();
    const pending = claudeHookTurn(ctx, turn);
    const settled = Promise.allSettled([pending]);
    try {
      await pins.gate.entered;
      await jobs.started(
        (job) => job.op === 'contextReads.ambientCandidates' && isRecallArgs(job.args),
        'the held store worker started the recall read',
      );
      const replaced = workerCounts.workersReplaced;
      execOn(pins.root, 'DROP TABLE memories');
      pins.gate.release();
      await expect(pending).rejects.toThrow(/no such table: memories/);
      await waitFor(() => workerCounts.workersReplaced === replaced + 1, {
        what: 'the executor stopped the recall read and freed its lane while the store stays locked',
      });
      unlock();
      await waitFor(() => held.executor.liveThreads() === 0, {
        what: 'the stopped reader exited once the lock was released',
      });
    } finally {
      jobs.restore();
      unlock();
      await pins.gate.finish();
      await settled;
    }
    const heldCtx = workerCtx(heldRoot, held.store);
    const retry = await claudeHookTurn(heldCtx, {
      stdinText: promptStdin(heldRoot, 's-b3'),
      project: resolveProjectIdentity(dirname(heldRoot)),
      scope: null,
      recall: {
        on: true,
        budgetMs: RECALL_BUDGET_MS,
        pause,
        within: (limits) => ({ ...heldCtx, store: storeForRequest(held.store, limits) }),
      },
      dedupe: false,
      sessionTurns,
    });
    expect(retry).toContain(RECALL_PIN);
    expect(retry).toContain(RECALL_HEADING);
    expect(pause.paused(Date.now())).toBe(false);
    expect(stderr.filter((line) => line.includes(RECALL_FAILED))).toEqual([]);
    expect(stderr.filter((line) => line.includes(LATE_RECALL))).toEqual([]);
  });

  it('stops waiting for recall and renders nothing when ctx.signal aborts during recall', async () => {
    vi.stubEnv('HIPPO_HOME', newRoot('hook-worker-b4-home'));
    vi.stubEnv('HIPPO_LOG', 'warn');
    const pins = await warmRecallWorker('hook-worker-b4-pins');
    const held = await warmGatedRecallWorker('hook-worker-b4-held', (op) => op === 'contextReads.ambientCandidates');
    const controller = new AbortController();
    const ctx: Context = { ...workerCtx(pins.root, pins.store), signal: controller.signal };
    const pause = recallPause();
    const stderr = captureStderr();
    let recallSignal: AbortSignal | undefined;
    const turn: ClaudeHookTurn = {
      stdinText: promptStdin(pins.root, 's-b4'),
      project: resolveProjectIdentity(dirname(pins.root)),
      scope: null,
      recall: {
        on: true,
        budgetMs: 60_000,
        pause,
        within: (limits) => {
          recallSignal = limits.signal;
          return {
            ...ctx,
            store: storeForRequest(held.store, {
              ...limits,
              deadline: new RequestDeadline(60_000),
            }),
          };
        },
      },
      dedupe: false,
    };
    let gateReleased = false;
    let settledWhileHeld = false;
    const pending = claudeHookTurn(ctx, turn).finally(() => {
      settledWhileHeld = !gateReleased && !held.gate.settled();
    });
    try {
      const ready = Promise.all([pins.settled('contextReads.ambientCandidates', 1), held.gate.entered]);
      await Promise.race([ready, pending]);
      controller.abort(new DeadlineExceededError('the request deadline passed'));
      await expect(pending).rejects.toThrow(DeadlineExceededError);
      expect(settledWhileHeld).toBe(true);
      expect(recallSignal?.aborted).toBe(true);
      expect(pause.paused(Date.now())).toBe(false);
      expect(stderr.filter((line) => line.includes(LATE_RECALL))).toEqual([]);
      expect(stderr.filter((line) => line.includes(RECALL_FAILED))).toEqual([]);
    } finally {
      gateReleased = true;
      await held.gate.finish();
      await Promise.allSettled([pending]);
    }
  });

  it('starts no context read for a turn whose request ended before it ran, with no session queue', async () => {
    vi.stubEnv('HIPPO_HOME', newRoot('hook-worker-b6-home'));
    vi.stubEnv('HIPPO_LOG', 'warn');
    const root = seedRecallRoot('hook-worker-b6');
    const { ops, store } = await workerAfterSetup(root);
    const before = ops.length;
    const controller = new AbortController();
    controller.abort(new Error('the request ended before the turn ran'));
    const ctx: Context = { ...workerCtx(root, store), signal: controller.signal };
    const turn: ClaudeHookTurn = {
      stdinText: promptStdin(root, 's-b6'),
      project: resolveProjectIdentity(dirname(root)),
      scope: null,
      recall: {
        on: true,
        budgetMs: RECALL_BUDGET_MS,
        pause: recallPause(),
        within: (limits) => ({ ...ctx, store: storeForRequest(store, limits) }),
      },
      dedupe: false,
    };
    await expect(claudeHookTurn(ctx, turn)).rejects.toThrow('the request ended before the turn ran');
    expect(ops.slice(before).filter((op) => op.startsWith('contextReads.') || op === 'base.continuity')).toEqual([]);
  });

  it('answers 504 deadline_exceeded on POST /v1/context/prompt when a shorter request deadline expires', async () => {
    vi.stubEnv('HIPPO_LOG', 'warn');
    const { server, postPrompt, release } = await promptRoute('hook-route-b2');

    const stderr = captureStderr();
    const countsBefore = await hookHealth(server);
    const unstarted = heldPosts((job) => job.op === 'base.continuity');
    vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', String(SERVER_HELD_READ_DEADLINE_MS));
    try {
      const res = await postPrompt('s-route-b2', { 'x-claude-hippo-dedupe': 'off' });
      expect(res.status).toBe(504);
      expect(await res.json()).toEqual({
        error: expect.stringContaining('the store did not answer the read'),
        code: 'deadline_exceeded',
        requestId: res.headers.get('x-request-id'),
      });
    } finally {
      vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', '0');
      unstarted.release();
      release();
    }
    const lateOps = (): string[] =>
      stderr.flatMap((line) => /ran '([^']+)' past its request's deadline/.exec(line)?.[1] ?? []);
    const countsAfter = await hookHealth(server);
    expect(countsAfter.store_jobs_expired).toBe(countsBefore.store_jobs_expired + 1);
    expect(countsAfter.store_workers_replaced).toBe(countsBefore.store_workers_replaced);
    expect(countsAfter.handler_deadlines).toBe(countsBefore.handler_deadlines + 1);

    const ok = await postPrompt('s-route-b2');
    const text = await ok.text();
    expect(ok.status, text).toBe(200);
    expect(JSON.parse(text)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: expect.stringContaining(RECALL_PIN),
      },
    });
    expect(text).toContain(RECALL_HEADING);
    expect(lateOps()).toEqual([]);
  });

  it('answers 504 deadline_exceeded on POST /v1/context/prompt when the request deadline expires on a read the worker has started, and logs the past-deadline read', async () => {
    vi.stubEnv('HIPPO_LOG', 'warn');
    const route = await promptRoute('hook-route-i2');
    const stderr = captureStderr();
    const reply = await startedReadAtDeadline(route, 's-route-i2', 'i2-started-read', 'base.continuity');
    expect(reply.status, reply.body).toBe(504);
    expect(JSON.parse(reply.body)).toEqual({
      error: expect.stringContaining('the store did not answer the read'),
      code: 'deadline_exceeded',
      requestId: 'i2-started-read',
    });
    expect(reply.after.store_jobs_expired).toBe(reply.before.store_jobs_expired + 1);
    expect(reply.after.handler_deadlines).toBe(reply.before.handler_deadlines + 1);
    const lateOps = stderr
      .filter((line) => line.includes('requestId=i2-started-read'))
      .flatMap((line) => /ran '([^']+)' past its request's deadline/.exec(line)?.[1] ?? []);
    expect(lateOps).toEqual(['base.continuity']);
  });

  it('answers 504 deadline_exceeded with default dedupe when a request deadline shorter than the ledger budget expires on the held store', async () => {
    vi.stubEnv('HIPPO_LOG', 'warn');
    const route = await promptRoute('hook-route-r81');
    captureStderr();
    const reply = await promptWithDeadline(route, 's-route-r81', SHORTER_THAN_LEDGER_BUDGET_MS);
    expect(reply.status, reply.body).toBe(504);
    expect(JSON.parse(reply.body)).toMatchObject({ code: 'deadline_exceeded', requestId: reply.requestId });
    const after = await hookHealth(route.server);
    expect(after.handler_deadlines).toBe(reply.before.handler_deadlines + 1);
    expect(after.store_jobs_expired).toBeGreaterThan(reply.before.store_jobs_expired);
  });

  it('answers 504 deadline_exceeded, never the holdout reply, when the pilot arm read is still running at a request deadline shorter than the ledger budget', async () => {
    vi.stubEnv('HIPPO_LOG', 'warn');
    const route = await promptRoute('hook-route-r82');
    writeFileSync(join(route.root, 'config.json'), JSON.stringify(PILOT_ON));
    captureStderr();
    const reply = await promptWithDeadline(route, 's-route-r82', SHORTER_THAN_LEDGER_BUDGET_MS);
    expect(reply.status, reply.body).toBe(504);
    expect(JSON.parse(reply.body)).toMatchObject({
      error: expect.stringContaining('the store did not answer the read'),
      code: 'deadline_exceeded',
      requestId: reply.requestId,
    });
    const after = await hookHealth(route.server);
    expect(after.handler_deadlines).toBe(reply.before.handler_deadlines + 1);
    expect(after.store_jobs_expired).toBe(reply.before.store_jobs_expired + 1);
  });

  it('binds each recall read to the request deadline, so with dedupe off a recall reply that lands after it by the clock is counted expired and the route answers 504', async () => {
    const route = await orderRoute('hook-route-r83', RECALL_ON);
    const late = ['ledger', 'pins', 'clock', 'recall', 'timer', 'budget'] as const;
    const run = await routeOrder(route, 's-route-r83', { 'x-claude-hippo-dedupe': 'off' }, late);
    expect([run.status, run.passedFirst, run.deadlines]).toEqual([504, true, 1]);
    expect(run.late).toBeGreaterThan(0);
    expect(run.expired).toBe(run.late);
  });

  it('stops a stalled ledger read at its budget while the store is held, so the default dedupe path answers 504 deadline_exceeded', async () => {
    vi.stubEnv('HIPPO_LOG', 'info');
    const route = await promptRoute('hook-route-r71');
    const stderr = captureStderr();
    const { body } = await stalledLedgerReadAtDeadline(route, 's-route-r71', 'base.continuity');
    expect(JSON.parse(body)).toMatchObject({ error: expect.stringContaining(READ_LATE), code: 'deadline_exceeded' });
    expect(stderr.filter((line) => line.includes(LEDGER_STOPPED_AT_BUDGET))).toHaveLength(1);
  });

  it('stops a stalled ledger read at its budget while the store is held, and answers without it once the store is free', async () => {
    vi.stubEnv('HIPPO_LOG', 'info');
    const route = await promptRoute('hook-route-i9');
    const stderr = captureStderr();
    const stalled = stalledLedgerRead(route, 's-route-i9', 'i9-stalled-ledger-read');
    const ownLines = (text: string): string[] =>
      stderr.filter((line) => line.includes('requestId=i9-stalled-ledger-read') && line.includes(text));
    try {
      await stalled.started();
      stalled.passBudget();
      await waitFor(() => ownLines(WORKER_STOPPED_LEDGER_READ).length > 0, {
        what: 'the store worker stopped the stalled ledger read at its budget while the store stayed held',
        timeoutMs: 3_000,
      });
      stalled.freeStore();
      const reply = await stalled.answered;
      expect(reply.status, reply.body).toBe(200);
      expect(reply.body).toContain(RECALL_PIN);
    } finally {
      route.release();
      await stalled.restore();
    }
    expect(ownLines(WORKER_STOPPED_LEDGER_READ)).toHaveLength(1);
    expect(ownLines(LEDGER_STOPPED_AT_BUDGET)).toHaveLength(1);
  });

  it.each([
    { label: 'default deadline', deadlineMs: undefined },
    { label: 'no deadline', deadlineMs: '0' },
  ])(
    'stops the stalled reads of POST /v1/context/prompt when its client closes the connection ($label), and logs no failure',
    async ({ label, deadlineMs }) => {
      vi.stubEnv('HIPPO_LOG', 'info');
      if (deadlineMs !== undefined) vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', deadlineMs);
      const { postPrompt, release, started } = await promptRoute(`hook-route-b5-${label.replaceAll(' ', '-')}`);
      const stderr = captureStderr();
      const client = new AbortController();
      try {
        const continuityEntered = started('base.continuity');
        const gone = postPrompt('s-route-b5', { 'x-claude-hippo-dedupe': 'off' }, client.signal);
        const settled = Promise.allSettled([gone]);
        await Promise.race([continuityEntered, settled]);
        client.abort();
        await settled;
        await waitFor(() => stderr.some((line) => line.includes('because its request ended')), {
          what: 'a stalled read stopped when the client closed the connection',
        });
      } finally {
        release();
      }
      expect(
        stderr.filter(
          (line) =>
            line.includes(' failed: ') ||
            line.includes('failure reply not sent') ||
            line.includes(RECALL_FAILED) ||
            line.includes('request failed after'),
        ),
      ).toEqual([]);

      const ok = await postPrompt('s-route-b5-next');
      const text = await ok.text();
      expect(ok.status, text).toBe(200);
      expect(text).toContain(RECALL_HEADING);
    },
  );

  it('stops a stalled ledger read of POST /v1/context/prompt when its client closes the connection, and logs no warning', async () => {
    vi.stubEnv('HIPPO_LOG', 'info');
    const { postPrompt, release, entered } = await promptRoute('hook-route-p3');
    const stderr = captureStderr();
    const client = new AbortController();
    try {
      const ledgerEntered = entered('ledger.lastSent');
      const gone = postPrompt('s-route-p3', {}, client.signal);
      const settled = Promise.allSettled([gone]);
      await Promise.race([ledgerEntered, settled]);
      client.abort();
      await settled;
      await waitFor(
        () => stderr.some((line) => line.includes('prompt hook ledger read stopped: its client closed the connection')),
        {
          what: 'the stalled ledger read stopped when the client closed the connection',
        },
      );
    } finally {
      release();
    }
    expect(
      stderr.filter(
        (line) =>
          (line.includes('prompt hook ledger') && (line.includes('warn:') || line.includes('failed:'))) ||
          line.includes(' failed: ') ||
          line.includes('failure reply not sent') ||
          line.includes(RECALL_FAILED) ||
          line.includes('request failed after'),
      ),
    ).toEqual([]);

    const ok = await postPrompt('s-route-p3-next');
    const text = await ok.text();
    expect(ok.status, text).toBe(200);
    expect(text).toContain(RECALL_HEADING);
  });

  it('gives an absolute-form POST /v1/context/prompt target a disconnect signal with deadlines off, and logs no failure', async () => {
    vi.stubEnv('HIPPO_LOG', 'info');
    vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', '0');
    const { server, hookKey, cwd, postPrompt, release, started } = await promptRoute('hook-route-abs');
    const stderr = captureStderr();
    const continuityEntered = started('base.continuity');
    const body = JSON.stringify({
      session_id: 's-route-abs',
      prompt: 'what does the deploy need first',
      cwd,
      hook_event_name: 'UserPromptSubmit',
    });
    const raw = startRawPrompt(server.url, 'http://host/v1/context/prompt', hookKey, body);
    try {
      await Promise.race([continuityEntered, raw.settled]);
      expect(raw.earlyOutcome()).toBeUndefined();
      raw.req.destroy();
      await raw.settled;
      await waitFor(
        () =>
          stderr.some((line) => line.includes('because its request ended')) &&
          stderr.some((line) => line.includes('request ended after its client closed the connection')),
        {
          what: 'the stalled read of absolute-form POST /v1/context/prompt stopped on disconnect',
        },
      );
    } finally {
      release();
    }
    expect(
      stderr.filter(
        (line) =>
          line.includes(' failed: ') ||
          line.includes('failure reply not sent') ||
          line.includes(RECALL_FAILED) ||
          line.includes('request failed after'),
      ),
    ).toEqual([]);

    const ok = await postPrompt('s-route-abs-next');
    const text = await ok.text();
    expect(ok.status, text).toBe(200);
    expect(text).toContain(RECALL_HEADING);
  });
});
