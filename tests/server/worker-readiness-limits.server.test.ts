import { describe, expect, it } from 'vitest';
import { RequestDeadline } from '../../src/base/util/request-scope.js';
import { StoreBusyError } from '../../src/base/util/store-blocked.js';
import { storeForRequest, workerSqliteStore } from '../../src/store/sqlite/runtime/worker-store.js';
import { makeRoot } from '../_helpers/make-root.js';

describe('readiness.ping on a worker store', () => {
  it('carries the request deadline and abort signal, so a request already gone starts no probe', async () => {
    const worker = workerSqliteStore(makeRoot('readiness-limits'));
    try {
      await worker.readiness.ping();
      const late = storeForRequest(worker, { deadline: new RequestDeadline(Date.now() - 1) });
      await expect(late.readiness.ping()).rejects.toBeInstanceOf(StoreBusyError);
      const gone = new AbortController();
      gone.abort(new Error('the caller went away'));
      await expect(storeForRequest(worker, { signal: gone.signal }).readiness.ping()).rejects.toThrow();
    } finally {
      await worker.close();
    }
  });
});
