import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClientGoneError, DeadlineExceededError } from '../../src/base/errors/http-errors.js';
import { threadClockNow } from '../../src/base/util/request-scope.js';
import { workerCounts } from '../../src/store/sqlite/runtime/executor-counts.js';
import { StoreBusyError } from '../../src/base/ports/store.js';
import type { ObjectByKind } from '../../src/base/records/object-types.js';
import { JOB_CLAIM } from '../../src/store/sqlite/runtime/worker-ops.js';
import { createSqliteExecutor } from '../_helpers/env-global-workers.js';
import {
  cleanups,
  holdWholeFile,
  holdWholeFileWhenFree,
  jobStarts,
  lockStoreFile,
  newRoot,
  undoAll,
} from '../_helpers/store-worker-server.js';
import { heldPosts, settled } from '../_helpers/store-call-holds.js';
import { waitFor } from '../_helpers/wait-for.js';

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(undoAll);

const LONG_WAIT_MS = 60_000;
const SHORT_DEADLINE_MS = 400;
const NEVER_RAN = /still waiting for a store worker/;
const ONE_DECISION = ['default', 'decision', { limit: 1 }];
const IDLE_STOP_MS = 50;
const INSIDE_SQLITE_MS = 500;
const STUCK_CHECK_MS = 1500;

describe("a read that overlaps the store's one busy reader", () => {
  it('waits behind that reader rather than on a reader thread started for it, and the second reader starts beside it', async () => {
    const root = newRoot('spare-reader');
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS });
    cleanups.push(() => executor.close());
    await executor.call('readiness.ping', [], { mode: 'write', requestId: undefined });
    executor.terminateWriter();
    while (executor.liveThreads() > 0) await new Promise((resolve) => setImmediate(resolve));
    const lock = holdWholeFile(root);
    const list = (deadlineAt?: number): Promise<ObjectByKind['decision'][]> =>
      executor.call('objects.listObjects', ONE_DECISION, { mode: 'read', requestId: undefined, deadlineAt });

    const held = list();
    const overlapping = list(threadClockNow() + SHORT_DEADLINE_MS);

    await expect(overlapping).rejects.toThrow(NEVER_RAN);
    await expect(overlapping).rejects.toBeInstanceOf(StoreBusyError);
    expect(executor.liveThreads()).toBe(2);
    lock.release();
    await expect(held).resolves.toEqual([]);
  });

  it('refuses an aborted or expired mode-read call before starting a spare reader', async () => {
    const root = newRoot('spare-reader-refused');
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS });
    cleanups.push(() => executor.close());
    await executor.call('readiness.ping', [], { mode: 'write', requestId: undefined });
    executor.terminateWriter();
    while (executor.liveThreads() > 0) await new Promise((resolve) => setImmediate(resolve));
    const lock = holdWholeFile(root);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      lock.release();
    };
    const list = (opts: { readonly deadlineAt?: number; readonly signal?: AbortSignal } = {}) =>
      executor.call<ObjectByKind['decision'][]>('objects.listObjects', ONE_DECISION, {
        mode: 'read',
        requestId: undefined,
        ...opts,
      });

    const held = list();
    const heldSettled = Promise.allSettled([held]);
    try {
      expect(executor.liveThreads()).toBe(1);

      const gone = new ClientGoneError('caller already gone');
      const aborted = new AbortController();
      aborted.abort(gone);
      await expect(list({ signal: aborted.signal })).rejects.toBe(gone);
      expect(executor.liveThreads()).toBe(1);

      await expect(list({ deadlineAt: threadClockNow() - 1 })).rejects.toBeInstanceOf(StoreBusyError);
      expect(executor.liveThreads()).toBe(1);

      release();
      await expect(held).resolves.toEqual([]);
    } finally {
      release();
      await heldSettled;
    }
  });

  it("queues a mode-read call on the stopped spare reader when the busy reader's queue is full", async () => {
    const root = newRoot('spare-reader-queue-full');
    const executor = createSqliteExecutor(root, {
      busyWaitMs: LONG_WAIT_MS,
      queueMax: 1,
      idleStopMs: IDLE_STOP_MS,
    });
    cleanups.push(() => executor.close());
    await executor.call('readiness.ping', [], { mode: 'write', requestId: undefined });
    executor.terminateWriter();
    while (executor.liveThreads() > 0) await new Promise((resolve) => setImmediate(resolve));
    const lock = holdWholeFile(root);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      lock.release();
    };
    const list = (): Promise<ObjectByKind['decision'][]> =>
      executor.call('objects.listObjects', ONE_DECISION, { mode: 'read', requestId: undefined });

    const held = list();
    const queued = list();
    let settled: Promise<unknown> = Promise.allSettled([held, queued]);
    try {
      await waitFor(() => executor.liveThreads() === 1, {
        what: 'the idle spare reader exited while the other reader stayed busy',
      });

      const refusalsBefore = workerCounts.queueRefusals;
      const third = list();
      settled = Promise.allSettled([held, queued, third]);
      await waitFor(() => executor.liveThreads() === 2, {
        what: 'the spare reader started when the busy reader queue was full',
      });
      expect(workerCounts.queueRefusals).toBe(refusalsBefore);

      const fourth = list();
      const refused = list();
      settled = Promise.allSettled([held, queued, third, fourth, refused]);
      await expect(refused).rejects.toThrow('has a full queue');
      expect(workerCounts.queueRefusals).toBe(refusalsBefore + 1);
      expect(executor.liveThreads()).toBe(2);

      release();
      await expect(Promise.all([held, queued, third, fourth])).resolves.toEqual([[], [], [], []]);
    } finally {
      release();
      await settled;
    }
  });
});

describe('a running read whose request ends', () => {
  async function idleReader(label: string, busyWaitMs = LONG_WAIT_MS, queueMax?: number) {
    const root = newRoot(label);
    const limits = queueMax === undefined ? {} : { queueMax };
    const executor = createSqliteExecutor(root, { busyWaitMs, idleStopMs: IDLE_STOP_MS, ...limits });
    cleanups.push(() => executor.close());
    await executor.call('readiness.ping', [], { mode: 'write', requestId: undefined });
    executor.terminateWriter();
    const list = (signal?: AbortSignal): Promise<ObjectByKind['decision'][]> =>
      executor.call('objects.listObjects', ONE_DECISION, { mode: 'pinned-read', requestId: undefined, signal });
    await expect(list()).resolves.toEqual([]);
    return { root, executor, list };
  }

  async function lockWhenNoThread(root: string, executor: { liveThreads(): number }) {
    await waitFor(() => executor.liveThreads() === 0, {
      what: 'every reader thread stopped while idle',
    });
    const lock = await holdWholeFileWhenFree(root);
    let released = false;
    return (): void => {
      if (released) return;
      released = true;
      lock.release();
    };
  }

  interface WorkerExitState {
    exited: boolean;
    readonly whenExited: Promise<void>;
  }

  interface ListWorkerTracker {
    readonly posts: Worker[];
    hasExited(worker: Worker): boolean;
    whenExited(worker: Worker): Promise<void>;
    restore(): void;
  }

  interface StoppedReaderProbe {
    readonly worker: Worker;
    readonly slot: 'drain' | 'stopping';
  }

  function captureListWorkers(): ListWorkerTracker {
    const states = new Map<Worker, WorkerExitState>();
    const posts: Worker[] = [];
    const realPostMessage = Worker.prototype.postMessage;
    const postSpy = vi.spyOn(Worker.prototype, 'postMessage');
    postSpy.mockImplementation((value, transferList) => {
      const target = postSpy.mock.contexts[postSpy.mock.contexts.length - 1];
      if (!(target instanceof Worker)) throw new Error('expected Worker receiver');
      const matched = value instanceof Object && 'op' in value && value.op === 'objects.listObjects';
      if (matched) {
        if (!states.has(target)) {
          let resolveExit: (() => void) | undefined;
          const whenExited = new Promise<void>((resolve) => {
            resolveExit = resolve;
          });
          const state: WorkerExitState = { exited: false, whenExited };
          states.set(target, state);
          target.once('exit', () => {
            state.exited = true;
            resolveExit?.();
          });
        }
        posts.push(target);
      }
      realPostMessage.call(target, value, transferList);
    });
    return {
      posts,
      hasExited: (worker) => states.get(worker)?.exited ?? false,
      whenExited: (worker) => {
        const state = states.get(worker);
        if (state === undefined) throw new Error('expected exit state for captured worker');
        return state.whenExited;
      },
      restore: () => {
        postSpy.mockRestore();
      },
    };
  }

  async function probeStoppedReader(
    tracker: ListWorkerTracker,
    list: (signal?: AbortSignal) => Promise<ObjectByKind['decision'][]>,
    reason: string,
  ): Promise<StoppedReaderProbe> {
    for (const insideMs of [INSIDE_SQLITE_MS, 2 * INSIDE_SQLITE_MS, 4 * INSIDE_SQLITE_MS]) {
      const ended = new AbortController();
      const postsBefore = tracker.posts.length;
      const read = list(ended.signal);
      const settled = Promise.allSettled([read]);
      const worker = tracker.posts[postsBefore];
      if (tracker.posts.length !== postsBefore + 1 || worker === undefined) {
        ended.abort(new Error(reason));
        await settled;
        throw new Error(`expected one synchronous listObjects post, got ${tracker.posts.length - postsBefore}`);
      }
      await pause(insideMs);
      const replacedBefore = workerCounts.workersReplaced;
      ended.abort(new Error(reason));
      const slot: 'drain' | 'stopping' = workerCounts.workersReplaced === replacedBefore + 1 ? 'drain' : 'stopping';
      await expect(read).rejects.toThrow(reason);
      await settled;
      const checkUntil = Date.now() + STUCK_CHECK_MS;
      while (!tracker.hasExited(worker) && Date.now() < checkUntil) await pause(25);
      if (!tracker.hasExited(worker)) return { worker, slot };
    }
    throw new Error('no read stayed inside its SQLite call in three tries');
  }

  async function stopInsideSqlite(
    executor: { liveThreads(): number },
    list: (signal?: AbortSignal) => Promise<ObjectByKind['decision'][]>,
    threads: number,
    reason: string,
  ): Promise<void> {
    const tracker = captureListWorkers();
    try {
      await probeStoppedReader(tracker, list, reason);
      expect(executor.liveThreads()).toBe(threads);
    } finally {
      tracker.restore();
    }
  }

  it('frees its reader at once: the next read runs on a new thread while the stopped one still waits on the lock, and again after that thread has exited', async () => {
    const { root, executor, list } = await idleReader('spare-reader-end');
    for (const round of [1, 2]) {
      const release = await lockWhenNoThread(root, executor);
      try {
        await stopInsideSqlite(executor, list, 1, 'the request ended');

        const next = list();
        await waitFor(() => executor.liveThreads() === 2, {
          what: `round ${round}: a new reader thread beside the stopped one`,
        });
        await pause(200);
        expect(executor.liveThreads()).toBe(2);

        release();
        await expect(next).resolves.toEqual([]);
        await waitFor(() => executor.liveThreads() === 0, {
          what: `round ${round}: the stopped thread exited once the lock was free`,
        });
      } finally {
        release();
      }
    }
  });

  it('stops a second running read the old way while the first stopped thread still drains, so the reader never has more than two threads', async () => {
    const { root, executor, list } = await idleReader('spare-reader-cap');
    const release = await lockWhenNoThread(root, executor);
    try {
      await stopInsideSqlite(executor, list, 1, 'the request ended');
      await stopInsideSqlite(executor, list, 2, 'the second request ended');

      const c = list();
      await pause(300);
      expect(executor.liveThreads()).toBe(2);

      release();
      await expect(c).resolves.toEqual([]);
      await waitFor(() => executor.liveThreads() === 0, {
        what: 'the stopped threads exited once the lock was free',
      });
    } finally {
      release();
    }
  });

  it('refuses a read whose request already ended with that end, without taking the one queue slot, and drops a queued one with it, while the lane is busy', async () => {
    const { root, executor, list } = await idleReader('spare-reader-abort', LONG_WAIT_MS, 1);
    const release = await lockWhenNoThread(root, executor);
    const busy = list();
    const busySettled = Promise.allSettled([busy]);
    try {
      await waitFor(() => executor.liveThreads() === 1, {
        what: 'one busy reader thread on the lock',
      });

      const ended = new AbortController();
      const endedReason = new ClientGoneError('gone');
      ended.abort(endedReason);
      const refusalsBefore = workerCounts.queueRefusals;
      const refused = list(ended.signal);
      const queuedController = new AbortController();
      const queuedReason = new ClientGoneError('gone in queue');
      const queued = list(queuedController.signal);
      const bothSettled = Promise.allSettled([refused, queued]);
      await expect(refused).rejects.toBe(endedReason);
      expect(executor.liveThreads()).toBe(1);
      queuedController.abort(queuedReason);
      await expect(queued).rejects.toBe(queuedReason);
      await bothSettled;
      expect(workerCounts.queueRefusals).toBe(refusalsBefore);
      expect(executor.liveThreads()).toBe(1);

      release();
      await expect(busy).resolves.toEqual([]);
      await waitFor(() => executor.liveThreads() === 0, {
        what: 'the busy reader stopped once the lock was free',
      });
    } finally {
      release();
      await busySettled;
    }
  });

  it('moves a second stopped reader into the drain slot when the first stopped thread exits, so a waiting read starts at once', async () => {
    const busyWaitMs = 10_000;
    const { root, executor, list } = await idleReader('spare-reader-promote', busyWaitMs);
    const release = await lockWhenNoThread(root, executor);
    const tracker = captureListWorkers();
    let waitingSettled: Promise<PromiseSettledResult<ObjectByKind['decision'][]>[]> = Promise.resolve([]);
    try {
      let draining = await probeStoppedReader(tracker, list, 'the request ended');
      expect(draining.slot).toBe('drain');

      let stopping = await probeStoppedReader(tracker, list, 'the second request ended');
      if (stopping.slot === 'drain' || tracker.hasExited(draining.worker)) {
        draining = stopping;
        stopping = await probeStoppedReader(tracker, list, 'the third request ended');
        if (stopping.slot === 'drain' || tracker.hasExited(draining.worker)) {
          throw new Error('the third reader was not stopped while the second reader still drained, after one roll');
        }
      }

      const replacedBefore = workerCounts.workersReplaced;
      const postsBefore = tracker.posts.length;
      const c = list();
      waitingSettled = Promise.allSettled([c]);
      expect(tracker.posts.length).toBe(postsBefore);

      await tracker.whenExited(draining.worker);
      expect(workerCounts.workersReplaced).toBe(replacedBefore + 1);
      expect(tracker.posts.length).toBe(postsBefore + 1);
      const promotedReplacement = tracker.posts[postsBefore];
      if (promotedReplacement === undefined) throw new Error('expected captured worker for waiting read');
      expect(promotedReplacement).not.toBe(draining.worker);
      expect(promotedReplacement).not.toBe(stopping.worker);
      expect(tracker.hasExited(stopping.worker)).toBe(false);
      expect(executor.liveThreads()).toBe(2);

      release();
      await expect(c).resolves.toEqual([]);
      await waitFor(() => executor.liveThreads() === 0, {
        what: 'the second stopped thread and the new reader exited once the lock was free',
      });
    } finally {
      release();
      tracker.restore();
      await waitingSettled;
    }
  });
});

describe('a read whose request ends before its new reader thread has started it', () => {
  it('drops the read unrun and keeps the thread, which starts the next read while the store is still locked', async () => {
    const root = newRoot('spare-reader-unstarted');
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS });
    cleanups.push(() => executor.close());
    const lock = await lockStoreFile(root, executor);
    let locked = true;
    const release = (): void => {
      if (!locked) return;
      locked = false;
      lock.release();
    };
    const list = (signal?: AbortSignal): Promise<ObjectByKind['decision'][]> =>
      executor.call('objects.listObjects', ONE_DECISION, { mode: 'pinned-read', requestId: undefined, signal });
    const jobs = jobStarts();
    try {
      const replacedBefore = workerCounts.workersReplaced;
      const ended = new AbortController();
      const read = list(ended.signal);
      ended.abort(new Error('the ledger budget ran out'));
      await expect(read).rejects.toThrow('the ledger budget ran out');
      const next = list();
      await jobs.started(() => true, 'the kept thread started the next read');
      expect(jobs.posted).toHaveLength(2);
      expect(executor.liveThreads()).toBe(1);
      release();
      await expect(next).resolves.toEqual([]);
      expect(workerCounts.workersReplaced).toBe(replacedBefore);
    } finally {
      jobs.restore();
      release();
    }
  });
});

describe("reads held unsent on both of a store's readers when their deadline passes", () => {
  it('are dropped unrun and counted once each, and neither reader thread is replaced', async () => {
    const root = newRoot('spare-reader-both-held');
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS });
    cleanups.push(() => executor.close());
    await executor.call('readiness.ping', [], { mode: 'write', requestId: undefined });
    const expiredBefore = workerCounts.jobsExpired;
    const replacedBefore = workerCounts.workersReplaced;
    const reads = heldPosts((job) => job.op === 'objects.listObjects');
    const deadlineAt = threadClockNow() + SHORT_DEADLINE_MS;
    const results = (['read', 'pinned-read'] as const).map((mode) =>
      settled(executor.call('objects.listObjects', ONE_DECISION, { mode, requestId: undefined, deadlineAt })),
    );
    expect(reads.heldWorkers()).toBe(2);
    const errors = (await Promise.all(results)).map((result) => (result.ok ? undefined : result.error));
    expect(errors).toEqual([expect.any(DeadlineExceededError), expect.any(DeadlineExceededError)]);
    const claims = reads.held.map(({ job }) => job.startClaim && Atomics.load(new Int32Array(job.startClaim), 0));
    expect(claims).toEqual([JOB_CLAIM.dropped, JOB_CLAIM.dropped]);
    expect(workerCounts.jobsExpired - expiredBefore).toBe(2);
    expect(workerCounts.workersReplaced).toBe(replacedBefore);
  });
});
