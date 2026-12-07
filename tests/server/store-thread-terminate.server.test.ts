import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { log, type LogFields } from '../../src/base/util/log.js';
import { makeRoot } from '../_helpers/make-root.js';
import { both, forAll, int, pick } from '../_helpers/property.js';
import { cleanups, patientStore, undoAll } from '../_helpers/store-worker-server.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await undoAll();
});

const HUNG = { Error, RangeError, TypeError };
const STUCK = 'the store worker did not terminate cleanly';

async function settle(until: () => boolean): Promise<void> {
  const stop = Date.now() + 400;
  while (!until() && Date.now() < stop) await new Promise((resolve) => setTimeout(resolve, 5));
}

describe('a store thread that will not stop', () => {
  it('warns with the error class and stack each time a stopped writer thread fails to terminate', async () => {
    const { executor, store } = patientStore(makeRoot('terminate'));
    cleanups.push(() => store.close());
    const terminate = Worker.prototype.terminate;
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    await forAll(
      184,
      3,
      both(int(1, 2), pick(['Error', 'RangeError', 'TypeError'] as const)),
      async ([stops, kind]) => {
        warn.mockClear();
        vi.spyOn(Worker.prototype, 'terminate').mockImplementation(function (this: Worker) {
          return terminate.call(this).then(() => Promise.reject(new HUNG[kind]('the thread hung')));
        });
        for (let i = 0; i < stops; i++) {
          await executor.call('readiness.ping', [], { mode: 'write', requestId: undefined });
          executor.terminateWriter();
          await settle(() => executor.liveThreads() === 0);
        }
        const lines = (): Array<LogFields | undefined> =>
          warn.mock.calls.filter(([message]) => message === STUCK).map(([, fields]) => fields);
        await settle(() => lines().length >= stops);
        const warned =
          lines().length === stops &&
          lines().every((fields) => fields?.['errorClass'] === kind && Boolean(fields?.['stack']));
        expect(warned ? 'warned with its error' : 'went silent').toBe('warned with its error');
      },
    );
  });
});
