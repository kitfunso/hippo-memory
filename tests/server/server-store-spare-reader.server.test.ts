import { afterEach, describe, expect, it } from 'vitest';
import { StoreBusyError } from '../../src/base/ports/store.js';
import type { ObjectByKind } from '../../src/base/records/object-types.js';
import { createSqliteExecutor } from '../_helpers/env-global-workers.js';
import { cleanups, holdWholeFile, newRoot, undoAll } from '../_helpers/store-worker-server.js';

afterEach(undoAll);

const LONG_WAIT_MS = 60_000;
const SHORT_DEADLINE_MS = 400;
const NEVER_RAN = /still waiting for a store worker/;
const ONE_DECISION = ['default', 'decision', { limit: 1 }];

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
