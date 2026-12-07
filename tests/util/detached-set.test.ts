// The keeper of work a call starts and does not wait on: what it logs, what settle() waits for, and withDetached's
// choice between the root's keeper and a keeper of the call's own.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DetachedSet } from '../../src/base/util/detached-set.js';
import { withDetached } from '../../src/api/detached.js';
import { log } from '../../src/base/util/log.js';
import type { DetachedWork } from '../../src/domain/search/detached-work.js';
import { withStoreRuntime } from '../../src/surface/open-store.js';
import { arr, both, forAll, int } from '../_helpers/property.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('DetachedSet', () => {
  it('logs a rejection nothing caught, with its error fields, and still settles', async () => {
    const error = vi.spyOn(log, 'error').mockImplementation(() => undefined);
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const kept = new DetachedSet();
      kept.detach(Promise.reject(new TypeError('the embed endpoint refused')));
      expect(await kept.settle()).toBe(0);
      await new Promise((resolve) => setImmediate(resolve));
      expect(error).toHaveBeenCalledWith(
        'detached work failed: the embed endpoint refused',
        expect.objectContaining({ errorClass: 'TypeError', stack: expect.stringContaining('TypeError') }),
      );
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('withDetached', () => {
  it('a call with no keeper and a command runtime each resolve only after all the work they detached', async () => {
    const hops = (n: number): Promise<void> =>
      n === 0 ? Promise.resolve() : new Promise((resolve) => setImmediate(() => resolve(hops(n - 1))));
    const tree = arr(both(int(0, 3), arr(int(0, 3), 0, 2)), 1, 5);
    await forAll(0x3703, 30, tree, async (works) => {
      const total = works.reduce((sum, [, kids]) => sum + 1 + kids.length, 0);
      const ended = { call: 0, command: 0 };
      const start = (keeper: DetachedWork, root: keyof typeof ended): void => {
        for (const [delay, kids] of works) {
          keeper.detach(
            hops(delay).then(() => {
              ended[root]++;
              for (const kid of kids) keeper.detach(hops(kid).then(() => ended[root]++));
            }),
          );
        }
      };
      await withDetached({}, (detached) => start(detached, 'call'));
      await withStoreRuntime(async (runtime) => start(runtime, 'command'));
      expect(ended).toEqual({ call: total, command: total });
    });
  });
});
