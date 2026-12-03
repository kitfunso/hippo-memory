import { afterEach, describe, expect, it } from 'vitest';
import { ClientGoneError } from '../../src/base/errors/http-errors.js';
import { workerCounts } from '../../src/store/sqlite/runtime/executor-counts.js';
import { StoreBusyError } from '../../src/base/ports/store.js';
import type { ObjectByKind } from '../../src/base/records/object-types.js';
import { createSqliteExecutor } from '../_helpers/env-global-workers.js';
import { cleanups, holdWholeFile, holdWholeFileWhenFree, newRoot, undoAll } from '../_helpers/store-worker-server.js';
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
    const overlapping = list(Date.now() + SHORT_DEADLINE_MS);

    await expect(overlapping).rejects.toThrow(NEVER_RAN);
    await expect(overlapping).rejects.toBeInstanceOf(StoreBusyError);
    expect(executor.liveThreads()).toBe(2);
    lock.release();
    await expect(held).resolves.toEqual([]);
  });
});

describe('a running read whose request ends', () => {
  function withinMs<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
    return Promise.race([
      promise,
      pause(ms).then((): never => {
        throw new Error(`timed out after ${ms} ms waiting for: ${what}`);
      }),
    ]);
  }

  async function idleReader(label: string, busyWaitMs = LONG_WAIT_MS) {
    const root = newRoot(label);
    const executor = createSqliteExecutor(root, { busyWaitMs, idleStopMs: IDLE_STOP_MS });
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
      timeoutMs: 2000,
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

  async function stopInsideSqlite(
    executor: { liveThreads(): number },
    list: (signal?: AbortSignal) => Promise<ObjectByKind['decision'][]>,
    threads: number,
    reason: string,
  ): Promise<number> {
    for (const insideMs of [INSIDE_SQLITE_MS, 2 * INSIDE_SQLITE_MS, 4 * INSIDE_SQLITE_MS]) {
      const ended = new AbortController();
      const startedAt = Date.now();
      const read = list(ended.signal);
      const settled = Promise.allSettled([read]);
      await waitFor(() => executor.liveThreads() === threads, {
        timeoutMs: 5000,
        what: `${threads} reader thread(s) with the read on the newest`,
      });
      await pause(insideMs);
      ended.abort(new Error(reason));
      await expect(read).rejects.toThrow(reason);
      await settled;
      const checkUntil = Date.now() + STUCK_CHECK_MS;
      while (executor.liveThreads() === threads && Date.now() < checkUntil) await pause(25);
      if (executor.liveThreads() === threads) return startedAt;
    }
    throw new Error(`no read reached its SQLite call on reader thread ${threads} in three tries`);
  }

  it('frees its reader at once: the next read runs on a new thread while the stopped one still waits on the lock, and again after that thread has exited', async () => {
    const { root, executor, list } = await idleReader('spare-reader-end');
    for (const round of [1, 2]) {
      const release = await lockWhenNoThread(root, executor);
      try {
        await stopInsideSqlite(executor, list, 1, 'the request ended');

        const next = list();
        await waitFor(() => executor.liveThreads() === 2, {
          timeoutMs: 2000,
          what: `round ${round}: a new reader thread beside the stopped one`,
        });
        await pause(200);
        expect(executor.liveThreads()).toBe(2);

        release();
        await expect(next).resolves.toEqual([]);
        await waitFor(() => executor.liveThreads() === 0, {
          timeoutMs: 2000,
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
        timeoutMs: 2000,
        what: 'the stopped threads exited once the lock was free',
      });
    } finally {
      release();
    }
  });

  it('refuses a read whose request already ended with that end, and drops a queued one with it, while the lane is busy', async () => {
    const { root, executor, list } = await idleReader('spare-reader-abort');
    const release = await lockWhenNoThread(root, executor);
    const busy = list();
    const busySettled = Promise.allSettled([busy]);
    try {
      await waitFor(() => executor.liveThreads() === 1, {
        timeoutMs: 2000,
        what: 'one busy reader thread on the lock',
      });

      const ended = new AbortController();
      const endedReason = new ClientGoneError('gone');
      ended.abort(endedReason);
      const refused = list(ended.signal);
      const refusedSettled = Promise.allSettled([refused]);
      await expect(withinMs(refused, 200, 'refuse an already-aborted read')).rejects.toBe(endedReason);
      await refusedSettled;
      expect(executor.liveThreads()).toBe(1);

      const queuedController = new AbortController();
      const queuedReason = new ClientGoneError('gone in queue');
      const queued = list(queuedController.signal);
      const queuedSettled = Promise.allSettled([queued]);
      queuedController.abort(queuedReason);
      await expect(withinMs(queued, 200, 'drop a queued read on abort')).rejects.toBe(queuedReason);
      await queuedSettled;
      expect(executor.liveThreads()).toBe(1);

      release();
      await expect(busy).resolves.toEqual([]);
      await waitFor(() => executor.liveThreads() === 0, {
        timeoutMs: 2000,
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
    let waitingSettled: Promise<PromiseSettledResult<ObjectByKind['decision'][]>[]> = Promise.resolve([]);
    try {
      await stopInsideSqlite(executor, list, 1, 'the request ended');
      await pause(4000);
      const secondStarted = await stopInsideSqlite(executor, list, 2, 'the second request ended');
      const replaced = workerCounts.workersReplaced;

      const c = list();
      waitingSettled = Promise.allSettled([c]);
      await waitFor(() => workerCounts.workersReplaced === replaced + 1, {
        timeoutMs: secondStarted + busyWaitMs - Date.now(),
        what: 'the second stopped reader moved into the drain slot before its own lock wait could end',
      });
      expect(executor.liveThreads()).toBe(2);

      release();
      await expect(c).resolves.toEqual([]);
      await waitFor(() => executor.liveThreads() === 0, {
        timeoutMs: 5000,
        what: 'the second stopped thread and the new reader exited once the lock was free',
      });
    } finally {
      release();
      await waitingSettled;
    }
  });
});
