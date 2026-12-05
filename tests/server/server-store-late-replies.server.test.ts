import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeadlineExceededError } from '../../src/base/errors/http-errors.js';
import type { Prediction } from '../../src/base/ports/store/objects.js';
import { predictionMirror } from '../../src/base/records/prediction.js';
import { log } from '../../src/base/util/log.js';
import { evalNow } from '../../src/infra/eval-switches.js';
import { workerCounts } from '../../src/store/sqlite/runtime/executor-counts.js';
import { createSqliteExecutor } from '../_helpers/env-global-workers.js';
import { makeRoot } from '../_helpers/make-root.js';
import { cleanups, holdWriteLock, lockStoreFile, onDb, undoAll } from '../_helpers/store-worker-server.js';

const LONG_WAIT_MS = 60_000;
const PAST_DEADLINE = "past its request's deadline";
const READ_OP = 'objects.listObjects';
const READ_ARGS = ['default', 'prediction', { limit: 1 }];
const SAVE_OP = 'objects.saveObject';

afterEach(undoAll);

const newRoot = (): string => makeRoot('store-late-replies');

function watchPastDeadline() {
  const warns = vi.spyOn(log, 'warn');
  const expired = new Promise<void>((resolve) => {
    warns.mockImplementation((message) => {
      if (message.includes(PAST_DEADLINE)) resolve();
    });
  });
  return {
    expired,
    warnCount: () => warns.mock.calls.filter(([message]) => message.includes(PAST_DEADLINE)).length,
  };
}

function saveArgs(claimText: string) {
  const saved = { classTag: 'release', claimText };
  return [
    'default',
    'prediction',
    { ...saved, mirror: predictionMirror('default', saved, 30, evalNow()), actor: 'test' },
  ];
}

function claims(root: string): string[] {
  return onDb(root, (db) => {
    const rows = db.prepare('SELECT claim_text FROM predictions ORDER BY id').all() as Array<{ claim_text: string }>;
    return rows.map((row) => row.claim_text);
  });
}

function stallShortTimers<T>(run: () => T) {
  const realSetTimeout = globalThis.setTimeout;
  let stalled = 0;
  const timerSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay) => {
    const isShort = delay === undefined || delay <= 50;
    if (isShort) stalled += 1;
    return realSetTimeout(callback, isShort ? LONG_WAIT_MS : delay);
  });
  try {
    return { value: run(), stalled };
  } finally {
    timerSpy.mockRestore();
  }
}

describe("a store reply that lands after its request's deadline", () => {
  it('answers a busy reply that lands after its deadline with 504 even when the deadline timer has not run yet', async () => {
    const root = newRoot();
    const executor = createSqliteExecutor(root, { busyWaitMs: 500 });
    cleanups.push(() => executor.close());
    await lockStoreFile(root, executor);
    const before = workerCounts.jobsExpired;
    const { expired, warnCount } = watchPastDeadline();
    const { value: call, stalled } = stallShortTimers(() =>
      executor.call(READ_OP, READ_ARGS, {
        mode: 'read',
        requestId: undefined,
        deadlineAt: Date.now() + 50,
      }),
    );
    expect(stalled).toBe(1);
    await expect(call).rejects.toBeInstanceOf(DeadlineExceededError);
    await expect(call).rejects.toThrow('did not answer the read');
    await expired;
    expect(workerCounts.jobsExpired).toBe(before + 1);
    expect(warnCount()).toBe(1);
  });

  it('answers a read that succeeds after its deadline with 504 even when the deadline timer has not run yet', async () => {
    const root = newRoot();
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS });
    cleanups.push(() => executor.close());
    const lock = await lockStoreFile(root, executor);
    const before = workerCounts.jobsExpired;
    const { expired, warnCount } = watchPastDeadline();
    const { value: call, stalled } = stallShortTimers(() =>
      executor.call(READ_OP, READ_ARGS, {
        mode: 'read',
        requestId: undefined,
        deadlineAt: Date.now() + 50,
      }),
    );
    expect(stalled).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    lock.release();
    await expect(call).rejects.toBeInstanceOf(DeadlineExceededError);
    await expect(call).rejects.toThrow('did not answer the read');
    await expired;
    expect(workerCounts.jobsExpired).toBe(before + 1);
    expect(warnCount()).toBe(1);
  });

  it('answers a write that fails after its deadline with 504 nothing saved even when the deadline timer has not run yet', async () => {
    const root = newRoot();
    const executor = createSqliteExecutor(root, { busyWaitMs: 500 });
    cleanups.push(() => executor.close());
    await executor.call('readiness.ping', [], { mode: 'write', requestId: undefined });
    const lock = holdWriteLock(root);
    const before = workerCounts.jobsExpired;
    const { expired, warnCount } = watchPastDeadline();
    const args = saveArgs('late write failure');
    const { value: call, stalled } = stallShortTimers(() =>
      executor.call(SAVE_OP, args, {
        mode: 'write',
        requestId: undefined,
        deadlineAt: Date.now() + 50,
      }),
    );
    expect(stalled).toBe(1);
    await expect(call).rejects.toBeInstanceOf(DeadlineExceededError);
    await expect(call).rejects.toThrow('nothing was saved');
    await expired;
    lock.release();
    expect(claims(root)).toEqual([]);
    expect(workerCounts.jobsExpired).toBe(before + 1);
    expect(warnCount()).toBe(1);
  });

  it('keeps the reply of a write that commits after its deadline when the deadline timer has not run yet, and counts it once', async () => {
    const root = newRoot();
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS });
    cleanups.push(() => executor.close());
    await executor.call('readiness.ping', [], { mode: 'write', requestId: undefined });
    const lock = holdWriteLock(root);
    const before = workerCounts.jobsExpired;
    const { expired, warnCount } = watchPastDeadline();
    const args = saveArgs('late write commit');
    const { value: call, stalled } = stallShortTimers(() =>
      executor.call<Prediction>(SAVE_OP, args, {
        mode: 'write',
        requestId: undefined,
        deadlineAt: Date.now() + 50,
      }),
    );
    expect(stalled).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    lock.release();
    await expect(call).resolves.toMatchObject({ claimText: 'late write commit' });
    await expired;
    expect(claims(root)).toEqual(['late write commit']);
    expect(workerCounts.jobsExpired).toBe(before + 1);
    expect(warnCount()).toBe(1);
  });
});
