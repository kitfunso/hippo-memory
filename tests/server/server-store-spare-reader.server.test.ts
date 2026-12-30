import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { workerCounts } from '../../src/store/sqlite/runtime/executor-counts.js';
import type { ObjectByKind } from '../../src/base/records/object-types.js';
import type { Job } from '../../src/store/sqlite/runtime/worker-ops.js';
import { createSqliteExecutor } from '../_helpers/env-global-workers.js';
import { heldPosts, isStarted } from '../_helpers/store-call-holds.js';
import { cleanups, holdWholeFileWhenFree, newRoot, undoAll } from '../_helpers/store-worker-server.js';
import { waitFor } from '../_helpers/wait-for.js';

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(undoAll);

const LONG_WAIT_MS = 60_000;
const ONE_DECISION = ['default', 'decision', { limit: 1 }];
const IDLE_STOP_MS = 50;
const INSIDE_SQLITE_MS = 500;
const STUCK_CHECK_MS = 1500;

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
    lastIsStarted(): boolean;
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
    let last: Job | undefined;
    const realPostMessage = Worker.prototype.postMessage;
    const postSpy = vi.spyOn(Worker.prototype, 'postMessage');
    postSpy.mockImplementation((value: Job | 'stop', transferList) => {
      const target = postSpy.mock.contexts[postSpy.mock.contexts.length - 1];
      if (!(target instanceof Worker)) throw new Error('expected Worker receiver');
      if (value !== 'stop' && value.op === 'objects.listObjects') {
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
        last = value;
      }
      realPostMessage.call(target, value, transferList);
    });
    return {
      posts,
      lastIsStarted: () => last !== undefined && isStarted(last),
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
      // A read that no thread has begun is dropped with no stop, so its thread never exits.
      await waitFor(() => tracker.lastIsStarted(), { what: 'a reader thread began the read' });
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

describe('an optional read while the only started reader is busy', () => {
  it('starts the spare reader for it on a queue of one call, and does not refuse it', async () => {
    const executor = createSqliteExecutor(newRoot('optional-spare'), { queueMax: 1 });
    cleanups.push(() => executor.close());
    await executor.call('readiness.ping', [], { mode: 'read', requestId: undefined });
    const held = heldPosts((job) => job.op === 'readiness.ping');
    const busy = executor.call('readiness.ping', [], { mode: 'read', requestId: undefined });
    try {
      await waitFor(() => held.held.length === 1, { what: 'the started reader took the held read' });
      const optional = executor.call('objects.listObjects', ONE_DECISION, {
        mode: 'read',
        requestId: undefined,
        optional: true,
      });
      await expect(optional).resolves.toEqual([]);
    } finally {
      held.release();
      await busy;
    }
  });
});
