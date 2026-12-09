// readBody's cap and deadline: a slow body fails with its own error class, and the deadline timer never outlives the read.
import { describe, it, expect } from 'vitest';
import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { BodyTooLargeError, ClientGoneError } from '../../src/base/errors/http-errors.js';
import { readBody } from '../../src/surface/http/http-util.js';

// SAFETY: readBody only iterates the request's chunks, which any Readable also yields.
const asRequest = (stream: Readable): IncomingMessage => stream as IncomingMessage;

describe('readBody deadline', () => {
  it('keeps the cap when no deadline is given', async () => {
    await expect(readBody(asRequest(Readable.from([Buffer.from('abcdef')])), { maxBytes: 4 })).rejects.toBeInstanceOf(
      BodyTooLargeError,
    );
    expect(await readBody(asRequest(Readable.from([Buffer.from('abcd')])), { maxBytes: 4 })).toBe('abcd');
  });
});

function partialStreamThenDestroy(err?: Error): Readable {
  let sent = false;
  return new Readable({
    read() {
      if (sent) return;
      sent = true;
      this.push('{"partial":');
      queueMicrotask(() => this.destroy(err));
    },
  });
}

describe('readBody client disconnect', () => {
  it('rejects with ClientGoneError when the stream closes incomplete or was aborted before reading', async () => {
    await expect(readBody(asRequest(partialStreamThenDestroy()), { deadlineMs: 60_000 })).rejects.toBeInstanceOf(
      ClientGoneError,
    );

    const closedEarly = new Readable({ read() {} });
    closedEarly.push('{"partial":');
    const closed = new Promise<void>((resolve) => {
      closedEarly.once('close', resolve);
    });
    closedEarly.destroy();
    await closed;
    await expect(readBody(asRequest(closedEarly), { deadlineMs: 60_000 })).rejects.toBeInstanceOf(ClientGoneError);

    const preAborted = Object.assign(new Readable({ read() {} }), { aborted: true });
    try {
      await expect(readBody(asRequest(preAborted), { deadlineMs: 60_000 })).rejects.toBeInstanceOf(ClientGoneError);
    } finally {
      preAborted.destroy();
    }
  });

  it('preserves unrelated stream error types both before and during the read', async () => {
    const streamFault = Object.assign(new TypeError('stream fault'), { code: 'EIO' });
    const caughtDuring = await readBody(asRequest(partialStreamThenDestroy(streamFault)), { deadlineMs: 60_000 }).catch(
      (err: Error) => err,
    );
    expect(caughtDuring).toBe(streamFault);
    expect(caughtDuring).not.toBeInstanceOf(ClientGoneError);

    const priorFault = new RangeError('prior stream fault');
    const preErrored = new Readable({ read() {} });
    const closed = new Promise<void>((resolve) => {
      preErrored.once('error', () => undefined);
      preErrored.once('close', resolve);
    });
    preErrored.destroy(priorFault);
    await closed;
    const caughtBefore = await readBody(asRequest(preErrored), { deadlineMs: 60_000 }).catch((err: Error) => err);
    expect(caughtBefore).toBe(priorFault);
    expect(caughtBefore).not.toBeInstanceOf(ClientGoneError);
  });
});
