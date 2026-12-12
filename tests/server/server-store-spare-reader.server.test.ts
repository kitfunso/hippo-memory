import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { workerCounts } from '../../src/store/sqlite/runtime/executor-counts.js';
import { JOB_CLAIM } from '../../src/store/sqlite/runtime/worker-ops.js';
import type { ObjectByKind } from '../../src/base/records/object-types.js';
import { createSqliteExecutor } from '../_helpers/env-global-workers.js';
import { jobStarted, settled } from '../_helpers/store-call-holds.js';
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
    started(post: number): boolean;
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
    const claims: (SharedArrayBuffer | undefined)[] = [];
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
        claims.push(value.startClaim);
      }
      realPostMessage.call(target, value, transferList);
    });
    return {
      posts,
      started: (post) => {
        const claim = claims[post];
        return claim === undefined || Atomics.load(new Int32Array(claim), 0) === JOB_CLAIM.started;
      },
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
      // A thread starting under load can take longer than any pause, so time from its claim.
      await waitFor(() => tracker.started(postsBefore), { what: 'the reader thread started the read' });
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

describe('waiting for a reader thread', () => {
  async function heldJob(executor: ReturnType<typeof createSqliteExecutor>) {
    const started = jobStarted('readiness.ping');
    const held = settled(executor.call('readiness.ping', [], { mode: 'read', requestId: undefined }));
    await started;
    return { held };
  }

  it.each([
    { what: 'a job on its other reader waits on the store lock', readOnly: true },
    { what: 'its store setup waits on the store lock', readOnly: false },
  ])('answers twice while $what, since it waits on no store operation', async ({ readOnly }) => {
    const root = newRoot('reader-up-locked');
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS, readOnly });
    cleanups.push(() => executor.close());
    const lock = await holdWholeFileWhenFree(root);
    const { held } = readOnly ? await heldJob(executor) : { held: undefined };
    const both = settled(Promise.all([executor.readerUp(), executor.readerUp()]));
    let answered = false;
    void both.then(() => {
      answered = true;
    });
    await waitFor(() => answered, { what: 'both readerUp calls answered while the store was locked' });
    expect(await both).toEqual({ ok: true, value: [undefined, undefined] });
    lock.release();
    await held;
  });
});
