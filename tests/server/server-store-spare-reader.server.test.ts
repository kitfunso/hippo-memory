import { afterEach, describe, expect, it } from 'vitest';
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
  async function idleReader(label: string) {
    const root = newRoot(label);
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS, idleStopMs: IDLE_STOP_MS });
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
  ): Promise<void> {
    const ended = new AbortController();
    const read = list(ended.signal);
    const settled = Promise.allSettled([read]);
    await waitFor(() => executor.liveThreads() === threads, {
      timeoutMs: 2000,
      what: `${threads} reader thread(s) with the read on the newest`,
    });
    await pause(INSIDE_SQLITE_MS);
    ended.abort(new Error(reason));
    await expect(read).rejects.toThrow(reason);
    await settled;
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
});
