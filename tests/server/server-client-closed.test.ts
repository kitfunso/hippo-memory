import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ClientGoneError } from '../../src/base/errors/http-errors.js';
import { log } from '../../src/base/util/log.js';
import { answerRequest } from '../../src/surface/server/failure-replies.js';
import { noteAccess } from '../../src/surface/server/request.js';

type Cleanup = () => Promise<void> | void;
const cleanups: Cleanup[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const undo of cleanups.splice(0).reverse()) await undo();
});

describe('a request whose client closed the connection', () => {
  function waitForAbort(signal: AbortSignal | undefined): Promise<AbortSignal> {
    if (signal === undefined) return Promise.reject(new Error('expected a disconnect signal'));
    if (signal.aborted) return Promise.resolve(signal);
    return new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve(signal), { once: true });
    });
  }

  async function runClosedClientRequest(afterAbort: (signal: AbortSignal) => never) {
    const errors = vi.spyOn(log, 'error').mockImplementation(() => {});
    const trails = vi.spyOn(log, 'trail').mockImplementation(() => {});
    const warns = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const counts = { handlerDeadlines: 0 };
    let entered = (): void => {};
    const handlerEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let notifyDone = (): void => {};
    const handlerDone = new Promise<void>((resolve) => {
      notifyDone = resolve;
    });
    let headersSent = false;
    let writableEnded = false;
    let requestId: string | undefined;
    const server = createServer((req, res) => {
      answerRequest(
        req,
        res,
        async (limits) => {
          noteAccess(req, { route: '/v1/slow' });
          const header = res.getHeader('x-request-id');
          requestId = header?.toString();
          entered();
          try {
            const signal = await waitForAbort(limits.signal);
            afterAbort(signal);
          } finally {
            setImmediate(() => {
              headersSent = res.headersSent;
              writableEnded = res.writableEnded;
              notifyDone();
            });
          }
        },
        { slowWarnMs: undefined, counts },
      );
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          server.closeAllConnections();
          server.close((err) => (err ? reject(err) : resolve()));
        }),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    // SAFETY: a TCP listen on 127.0.0.1 always yields AddressInfo.
    const { port } = server.address() as AddressInfo;
    const client = new AbortController();
    const response = fetch(`http://127.0.0.1:${port}/v1/slow?q=private-query`, {
      method: 'POST',
      signal: client.signal,
    }).catch(() => undefined);
    await handlerEntered;
    client.abort();
    await Promise.all([response, handlerDone]);
    return { requestId, errors, trails, warns, headersSent, writableEnded };
  }

  it("throws signal.reason and logs 'request ended after its client closed the connection' with no failure and no reply", async () => {
    const { requestId, errors, trails, warns, headersSent, writableEnded } = await runClosedClientRequest((signal) => {
      const reason = signal.reason instanceof Error ? signal.reason : new ClientGoneError('unexpected abort reason');
      throw reason;
    });
    expect(headersSent).toBe(false);
    expect(writableEnded).toBe(false);
    expect(errors.mock.calls).toEqual([]);
    expect(trails.mock.calls.filter(([message]) => message.includes('after its client closed the connection'))).toEqual(
      [
        [
          'request ended after its client closed the connection',
          { requestId, method: 'POST', route: '/v1/slow', errorClass: 'ClientGoneError' },
        ],
      ],
    );
    expect(warns.mock.calls.filter(([message]) => message.includes('after its client closed the connection'))).toEqual(
      [],
    );
  });

  it("throws an unrelated error and logs 'request failed after its client closed the connection' with no client-gone line and no reply", async () => {
    const { requestId, errors, trails, warns, headersSent, writableEnded } = await runClosedClientRequest(() => {
      throw new Error('unrelated');
    });
    expect(headersSent).toBe(false);
    expect(writableEnded).toBe(false);
    expect(errors.mock.calls).toEqual([]);
    expect(warns.mock.calls.filter(([message]) => message.includes('after its client closed the connection'))).toEqual([
      [
        'request failed after its client closed the connection',
        {
          requestId,
          method: 'POST',
          route: '/v1/slow',
          failureStatus: 500,
          errorClass: 'Error',
        },
      ],
    ]);
    expect(trails.mock.calls.filter(([message]) => message.includes('after its client closed the connection'))).toEqual(
      [],
    );
    expect(JSON.stringify([warns.mock.calls, trails.mock.calls])).not.toContain('unrelated');
  });
});
