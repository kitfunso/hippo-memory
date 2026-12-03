// readBody's cap and deadline: a slow body fails with its own error class, and the deadline timer never outlives the read.
import { afterEach, describe, it, expect, vi } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { Readable } from 'node:stream';
import { BodyTimeoutError, BodyTooLargeError, ClientGoneError } from '../../src/base/errors/http-errors.js';
import { readBody } from '../../src/surface/http/http-util.js';

// SAFETY: readBody only iterates the request's chunks, which any Readable also yields.
const asRequest = (stream: Readable): IncomingMessage => stream as IncomingMessage;

/** One byte every few milliseconds, forever: a client trickling under every size cap. */
function trickle(): Readable {
  let timer: NodeJS.Timeout | undefined;
  return new Readable({
    read() {
      timer = setTimeout(() => this.push('x'), 5);
    },
    // Without this a pending push would still count as a live timer in the next test.
    destroy(err, done) {
      clearTimeout(timer);
      done(err);
    },
  });
}

const liveTimers = (): number => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;

describe('readBody deadline', () => {
  it('fails a never-ending stream with BodyTimeoutError once the deadline passes, and not before', async () => {
    vi.useFakeTimers();
    const body = trickle();
    try {
      const outcome = readBody(asRequest(body), { deadlineMs: 50 }).then(
        () => 'read',
        (err: Error) => err,
      );
      await vi.advanceTimersByTimeAsync(49);
      expect(await Promise.race([outcome, 'still reading'])).toBe('still reading');
      await vi.advanceTimersByTimeAsync(1);
      expect(await outcome).toBeInstanceOf(BodyTimeoutError);
    } finally {
      body.destroy();
      vi.useRealTimers();
    }
  });

  it('returns a body that arrives in time and leaves no timer behind', async () => {
    const before = liveTimers();
    expect(
      await readBody(asRequest(Readable.from([Buffer.from('{"a":'), Buffer.from('1}')])), { deadlineMs: 60_000 }),
    ).toBe('{"a":1}');
    expect(liveTimers()).toBe(before);
  });

  it('leaves no timer behind when the read ends over its cap', async () => {
    const before = liveTimers();
    await expect(
      readBody(asRequest(Readable.from([Buffer.from('abcdef')])), { maxBytes: 4, deadlineMs: 60_000 }),
    ).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(liveTimers()).toBe(before);
  });

  it('leaves no timer behind when the stream errors', async () => {
    const before = liveTimers();
    const broken = new Readable({
      read() {
        this.destroy(new Error('socket reset'));
      },
    });
    await expect(readBody(asRequest(broken), { deadlineMs: 60_000 })).rejects.toThrow('socket reset');
    expect(liveTimers()).toBe(before);
  });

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
  it('rejects with ClientGoneError on ECONNRESET after partial chunks and clears its deadline timer', async () => {
    const before = liveTimers();
    const broken = partialStreamThenDestroy(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
    await expect(readBody(asRequest(broken), { deadlineMs: 60_000 })).rejects.toBeInstanceOf(ClientGoneError);
    expect(liveTimers()).toBe(before);
  });

  it('rejects with ClientGoneError on aborted stream errors and aborted events', async () => {
    const abortedErr = partialStreamThenDestroy(new Error('aborted'));
    await expect(readBody(asRequest(abortedErr), { deadlineMs: 60_000 })).rejects.toBeInstanceOf(ClientGoneError);

    let sent = false;
    const abortedEvent = new Readable({
      read() {
        if (sent) return;
        sent = true;
        this.push('{"partial":');
        queueMicrotask(() => this.emit('aborted'));
      },
    });
    try {
      await expect(readBody(asRequest(abortedEvent), { deadlineMs: 60_000 })).rejects.toBeInstanceOf(ClientGoneError);
    } finally {
      abortedEvent.destroy();
    }
  });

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

const servers: Server[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

function isAddressInfo(addr: string | AddressInfo | null): addr is AddressInfo {
  return addr !== null && typeof addr !== 'string';
}

async function startHttpServer(onRequest: (req: IncomingMessage, res: ServerResponse) => void): Promise<number> {
  const server = createServer((req, res) => {
    res.on('error', () => undefined);
    onRequest(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  if (!isAddressInfo(addr)) throw new Error('expected TCP server address');
  return addr.port;
}

async function sendPartialRequest(port: number): Promise<Socket> {
  const socket = connect({ host: '127.0.0.1', port });
  sockets.push(socket);
  socket.on('error', () => undefined);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.write('POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 100\r\n\r\n{"partial":');
  return socket;
}

async function partialBodyRead(onFirstChunk?: (req: IncomingMessage) => void) {
  let chunkSeen = (): void => {};
  const gotChunk = new Promise<void>((resolve) => {
    chunkSeen = resolve;
  });
  let resolveResult: (err: Error) => void = () => {};
  const result = new Promise<Error>((resolve) => {
    resolveResult = resolve;
  });
  const port = await startHttpServer((req) => {
    void readBody(req, { deadlineMs: 60_000 }).then(
      () => resolveResult(new Error('expected readBody to reject')),
      resolveResult,
    );
    req.once('data', () => {
      chunkSeen();
      onFirstChunk?.(req);
    });
  });
  const socket = await sendPartialRequest(port);
  await gotChunk;
  return { socket, result };
}

describe('readBody on a real HTTP server', () => {
  it('preserves a req.destroy EIO error after the first chunk arrives', async () => {
    const fault = Object.assign(new Error('disk fault'), { code: 'EIO' });
    const { result } = await partialBodyRead((req) => req.destroy(fault));
    const err = await result;
    expect(err).toBe(fault);
    expect(err).not.toBeInstanceOf(ClientGoneError);
  });

  it('rejects with ClientGoneError when the client destroys its socket after a partial body', async () => {
    const { socket, result } = await partialBodyRead();
    socket.destroy();
    expect(await result).toBeInstanceOf(ClientGoneError);
  });
});
