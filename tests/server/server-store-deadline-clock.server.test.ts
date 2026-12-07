import { afterEach, describe, expect, it, vi } from 'vitest';
import { StoreBusyError } from '../../src/base/ports/store.js';
import { threadClockNow } from '../../src/base/util/request-scope.js';
import { workerCounts } from '../../src/store/sqlite/runtime/executor-counts.js';
import { createSqliteExecutor } from '../_helpers/env-global-workers.js';
import { cleanups, jobStarts, newRoot, undoAll } from '../_helpers/store-worker-server.js';

const WALL_CLOCK_STEP_MS = 5_000;
const DEADLINE_AHEAD_MS = 60_000;

afterEach(undoAll);

function executorWithWallClockStepBack() {
  const executor = createSqliteExecutor(newRoot('deadline-clock'));
  cleanups.push(() => executor.close());
  const realNow = Date.now.bind(Date);
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() - WALL_CLOCK_STEP_MS);
  return executor;
}

describe('the one clock a store call deadline is checked by', () => {
  it('gives the worker the exact deadline value the executor checks, with no clock conversion', async () => {
    const executor = executorWithWallClockStepBack();
    const jobs = jobStarts();
    cleanups.push(jobs.restore);
    const deadlineAt = threadClockNow() + DEADLINE_AHEAD_MS;
    await executor.call('readiness.ping', [], { mode: 'write', requestId: undefined, deadlineAt });
    const sent = jobs.posted.filter((job) => job.op === 'readiness.ping').map((job) => job.deadlineAt);
    expect(sent).toEqual([deadlineAt]);
  });

  it('refuses a call whose deadline passed on that clock, whatever the wall clock says', async () => {
    const executor = executorWithWallClockStepBack();
    const before = workerCounts.jobsExpired;
    const call = executor.call('readiness.ping', [], {
      mode: 'write',
      requestId: undefined,
      deadlineAt: threadClockNow() - 1,
    });
    await expect(call).rejects.toBeInstanceOf(StoreBusyError);
    expect(workerCounts.jobsExpired - before).toBe(1);
    expect(executor.liveThreads()).toBe(0);
  });
});
