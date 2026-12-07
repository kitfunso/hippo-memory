import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { postReply, type ReplyPort } from '../../src/base/util/thread-reply.js';
import { both, forAll, int, pick } from '../_helpers/property.js';

const failure = (cause: unknown) => ({ ok: false, why: cause instanceof Error ? cause.message : 'x' });

describe('postReply', () => {
  beforeEach(() => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('answers the caller once or ends the thread once, whichever posts fail', async () => {
    const posts = both(both(pick([true, false]), pick([true, false])), int(0, 99));
    await forAll(0x3803, 40, posts, ([[firstLands, secondLands], n]) => {
      const lands = [firstLands, secondLands];
      const posted: unknown[] = [];
      let calls = 0;
      let ended = 0;
      const port: ReplyPort = {
        postMessage: (message) => {
          if (!lands[calls++]) throw new Error(`post of ${n} refused`);
          posted.push(message);
        },
      };
      postReply(port, { reply: { ok: true, n }, transfer: [], failureOf: failure, what: 'reply', end: () => ended++ });
      const told = firstLands ? [{ ok: true, n }] : secondLands ? [{ ok: false, why: `post of ${n} refused` }] : [];
      expect({ posted, ended }).toEqual({ posted: told, ended: told.length === 0 ? 1 : 0 });
    });
  });
});
