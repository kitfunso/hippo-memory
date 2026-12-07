import { afterEach, describe, expect, it } from 'vitest';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { makeRoot } from '../_helpers/make-root.js';
import { arr, both, forAll, int, pick } from '../_helpers/property.js';
import { cleanups, holdWriteLock, patientStore, undoAll } from '../_helpers/store-worker-server.js';

afterEach(undoAll);

const QUEUED_TARGETS = `SELECT group_concat(target_id, ',') AS ids FROM (SELECT target_id FROM audit_log WHERE actor = 'queue' ORDER BY id)`;

function targets(root: string): string[] {
  const db = openHippoDb(root);
  try {
    return String(db.prepare(QUEUED_TARGETS).get()?.['ids'] ?? '').split(',');
  } finally {
    closeHippoDb(db);
  }
}

describe('a store call still queued when its request is abandoned', () => {
  it('never runs a queued write whose request was abandoned, and runs every other one in order', async () => {
    const root = makeRoot('queue-abandon');
    const { executor, store } = patientStore(root);
    cleanups.push(() => store.close());
    const append = (targetId: string, signal?: AbortSignal) =>
      executor.call('base.appendAuditEvents', [[{ tenantId: 'default', actor: 'queue', op: 'remember', targetId }]], {
        mode: 'write',
        requestId: targetId,
        signal,
      });
    await append('warm');
    let run = 0;
    await forAll(179, 4, both(arr(pick([true, false]), 0, 3), int(0, 3)), async ([others, at]) => {
      const abandons = [...others];
      abandons.splice(at % (others.length + 1), 0, true);
      const prefix = `r${run++}-`;
      const ids = abandons.map((_, i) => `${prefix}q${i}`);
      const lock = holdWriteLock(root);
      const running = append(`${prefix}held`);
      const controllers = abandons.map(() => new AbortController());
      const queued = Promise.allSettled(ids.map((id, i) => append(id, controllers[i]!.signal)));
      abandons.forEach((abandon, i) => abandon && controllers[i]!.abort(new Error('the request was abandoned')));
      lock.release();
      await running;
      await queued;
      const ran = targets(root).filter((id) => id.startsWith(prefix));
      const want = [`${prefix}held`, ...ids.filter((_, i) => !abandons[i])];
      const live = JSON.stringify(ran) === JSON.stringify(want);
      expect(live ? 'only live calls ran' : 'an abandoned call ran').toBe('only live calls ran');
    });
  });
});
