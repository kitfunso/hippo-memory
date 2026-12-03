// No unauthenticated caller can make the server buffer a large body or wait long for one: every keyed route checks
// the credential before it reads. The two webhook routes take no API key, so they check the signing secret and the signature headers first.

import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { makeRoot } from '../_helpers/make-root.js';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import { needsHippoDb, serve } from '../_helpers/store-switch.js';
import { serveKeyed, type KeyedServer } from '../_helpers/keyed-server.js';
import { portOnlyStore } from '../_helpers/port-only-store.js';
import { waitFor } from '../_helpers/wait-for.js';
import { CONNECTOR_GROUPS } from '../../src/surface/connectors/ingest.js';
import { ClientGoneError } from '../../src/base/errors/http-errors.js';
import type { AddonRoute, ServerHandle } from '../../src/server.js';
import { readBody } from '../../src/surface/http/http-util.js';
import { readLocalKey } from '../../src/surface/server/local-key.js';

/** An admin key, since only an admin passes the mint route's gate to its body read. */
function adminKey(root: string): string {
  const db = openHippoDb(root);
  try {
    return createApiKey(db, { tenantId: 'default', label: 'mint-body', role: 'admin' }).plaintext;
  } finally {
    closeHippoDb(db);
  }
}

/** Sends headers that promise a 2 MB body and a few bytes of it, never the rest; a server waiting for it never answers. */
function statusBeforeBodyArrives(port: number, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(
        `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer hk_bogus.notakey\r\n` +
          `Content-Type: application/json\r\nContent-Length: ${2 * 1024 * 1024}\r\n\r\n{"content":"x`,
      );
    });
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk.toString('utf8');
      const eol = data.indexOf('\r\n');
      if (eol >= 0) {
        socket.destroy();
        resolve(data.slice(0, eol));
      }
    });
    socket.on('error', reject);
  });
}

/** Sends headers that promise a body and never the body; resolves with the status line once the server closes the socket. */
function statusUntilServerCloses(
  port: number,
  path: string,
  credential = 'Authorization: Bearer hk_bogus.notakey\r\n',
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(
        `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${credential}` +
          `Content-Type: application/json\r\nContent-Length: 100\r\n\r\n`,
      );
    });
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk.toString('utf8');
    });
    socket.on('close', () => resolve(data.slice(0, Math.max(0, data.indexOf('\r\n')))));
    socket.on('error', reject);
  });
}

/** Slack headers of a request sent now, with a digest only a guess could match; they pass the checks made before the body. */
const slackHeaders = (): string =>
  `X-Slack-Signature: v0=${'0'.repeat(64)}\r\nX-Slack-Request-Timestamp: ${Math.floor(Date.now() / 1000)}\r\n`;

const WEBHOOKS = [
  ['/v1/connectors/slack/events', 'SLACK_SIGNING_SECRET', slackHeaders],
  ['/v1/connectors/github/events', 'GITHUB_WEBHOOK_SECRET', () => `X-Hub-Signature-256: sha256=${'0'.repeat(64)}\r\n`],
] as const;

describe('no route reads an unauthenticated body beyond a stated cap and deadline', () => {
  let root: string;
  let handle: KeyedServer;

  beforeEach(async () => {
    root = makeRoot('auth-before-body');
    handle = await serveKeyed({ hippoRoot: root, port: 0 });
  });

  afterEach(async () => {
    await handle.stop();
  });

  it.each([
    '/v1/memories',
    '/v1/outcome',
    '/v1/predictions',
    '/v1/decisions',
    '/v1/memories/mem_abc/archive',
    '/v1/project-briefs/refresh',
    '/v1/auth/keys',
    '/mcp',
  ])('POST %s answers 401 without waiting for the promised body', async (path) => {
    expect(await statusBeforeBodyArrives(handle.port, path)).toBe('HTTP/1.1 401 Unauthorized');
  });

  // Past the admin gate the key mint still reads under its own 4 KB cap and short deadline.
  it.skipIf(needsHippoDb('db'))('POST /v1/auth/keys answers 413 for a body over its 4 KB cap', async () => {
    const res = await fetch(`${handle.url}/v1/auth/keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey(root)}` },
      body: JSON.stringify({ label: 'x'.repeat(5000) }),
    });
    expect(res.status).toBe(413);
  });

  it.skipIf(needsHippoDb('db'))(
    'POST /v1/auth/keys answers 408 and drops the socket when an accepted caller never sends the promised body',
    async () => {
      await handle.stop();
      handle = await serveKeyed({ hippoRoot: root, port: 0, mintBodyDeadlineMs: 50 });
      const credential = `Authorization: Bearer ${adminKey(root)}\r\n`;
      expect(await statusUntilServerCloses(handle.port, '/v1/auth/keys', credential)).toBe(
        'HTTP/1.1 408 Request Timeout',
      );
    },
  );

  // Past auth (the local key) every other route reads through one shared reader, so one route stands for all.
  it('POST /mcp answers 408 and drops the socket when an accepted caller never sends the promised body', async () => {
    vi.stubEnv('HIPPO_BODY_TIMEOUT_MS', '50');
    try {
      const credential = `Authorization: Bearer ${handle.key}\r\n`;
      expect(await statusUntilServerCloses(handle.port, '/mcp', credential)).toBe('HTTP/1.1 408 Request Timeout');
    } finally {
      vi.stubEnv('HIPPO_BODY_TIMEOUT_MS', undefined);
    }
  });

  // A webhook's credential is its signature, so the signature headers stand where the bearer token does.
  it.each(WEBHOOKS)(
    'POST %s drops a caller whose body never arrives: 404 with no signing secret, 401 with no signature, 408 once a signed body stalls',
    async (path, secretEnv, signatureHeaders) => {
      await handle.stop();
      handle = await serveKeyed({ hippoRoot: root, port: 0, webhookBodyDeadlineMs: 50, keep: CONNECTOR_GROUPS });
      vi.stubEnv(secretEnv, undefined);
      expect(await statusUntilServerCloses(handle.port, path, signatureHeaders())).toBe('HTTP/1.1 404 Not Found');
      // Test-only signing material, not a real secret.
      vi.stubEnv(secretEnv, 'test-only-webhook-signing-material');
      expect(await statusUntilServerCloses(handle.port, path, '')).toBe('HTTP/1.1 401 Unauthorized');
      expect(await statusUntilServerCloses(handle.port, path, signatureHeaders())).toBe('HTTP/1.1 408 Request Timeout');
    },
  );

  // A store without the connector groups refuses each webhook at once, and closes the body it never reads.
  it.each(WEBHOOKS)(
    'POST %s on a store without the connector groups is a 501 that drops a caller whose body never arrives',
    async (path, secretEnv, signatureHeaders) => {
      await handle.stop();
      const store = portOnlyStore(root);
      onTestFinished(() => store.close());
      handle = await serveKeyed({ hippoRoot: root, port: 0, store });
      // Test-only signing material, not a real secret.
      vi.stubEnv(secretEnv, 'test-only-webhook-signing-material');
      expect(await statusUntilServerCloses(handle.port, path, signatureHeaders())).toBe('HTTP/1.1 501 Not Implemented');
    },
  );

  it('POST /v1/connectors/slack/events answers 401 to a stale timestamp or a signature that is no v0= digest, without waiting for the body', async () => {
    await handle.stop();
    handle = await serveKeyed({ hippoRoot: root, port: 0, webhookBodyDeadlineMs: 50, keep: CONNECTOR_GROUPS });
    vi.stubEnv('SLACK_SIGNING_SECRET', 'test-only-webhook-signing-material');
    const now = Math.floor(Date.now() / 1000);
    const digest = '0'.repeat(64);
    const refused = [
      `X-Slack-Signature: v0=${digest}\r\nX-Slack-Request-Timestamp: 1\r\n`,
      `X-Slack-Signature: v0=${digest}\r\nX-Slack-Request-Timestamp: ${now - 6 * 60}\r\n`,
      `X-Slack-Signature: v0=${digest}\r\nX-Slack-Request-Timestamp: ${now + 6 * 60}\r\n`,
      `X-Slack-Signature: v0=${digest}\r\nX-Slack-Request-Timestamp: soon\r\n`,
      `X-Slack-Signature: v0=00\r\nX-Slack-Request-Timestamp: ${now}\r\n`,
      `X-Slack-Signature: v1=${digest}\r\nX-Slack-Request-Timestamp: ${now}\r\n`,
      `X-Slack-Signature: v0=${'g'.repeat(64)}\r\nX-Slack-Request-Timestamp: ${now}\r\n`,
    ];
    for (const headers of refused) {
      expect(await statusUntilServerCloses(handle.port, '/v1/connectors/slack/events', headers), headers).toBe(
        'HTTP/1.1 401 Unauthorized',
      );
    }
  });

  it('POST /v1/connectors/github/events answers 401 to a signature header that is no SHA-256 digest, without waiting for the body', async () => {
    await handle.stop();
    handle = await serveKeyed({ hippoRoot: root, port: 0, webhookBodyDeadlineMs: 50, keep: CONNECTOR_GROUPS });
    vi.stubEnv('GITHUB_WEBHOOK_SECRET', 'test-only-webhook-signing-material');
    for (const malformed of ['sha256=00', 'sha1=' + '0'.repeat(40), `sha256=${'g'.repeat(64)}`]) {
      expect(
        await statusUntilServerCloses(
          handle.port,
          '/v1/connectors/github/events',
          `X-Hub-Signature-256: ${malformed}\r\n`,
        ),
      ).toBe('HTTP/1.1 401 Unauthorized');
    }
  });
});

function captureStderrLines(): string[] {
  const lines: string[] = [];
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  onTestFinished(() => stderr.mockRestore());
  return lines;
}

function waitForReadBodyStart(markerMs: number): Promise<void> {
  return new Promise((resolve) => {
    const realSetTimeout = globalThis.setTimeout;
    const timerSpy = vi.spyOn(globalThis, 'setTimeout');
    let seen = false;
    timerSpy.mockImplementation((callback, delay) => {
      const timer = realSetTimeout(callback, delay);
      if (!seen && delay === markerMs) {
        seen = true;
        timerSpy.mockRestore();
        setImmediate(resolve);
      }
      return timer;
    });
    onTestFinished(() => timerSpy.mockRestore());
  });
}

function openBodySocket(port: number, rawRequest: string) {
  let closedState = false;
  let resolveFlushed: () => void = () => undefined;
  const flushed = new Promise<void>((resolve) => {
    resolveFlushed = resolve;
  });
  const socket = connect(port, '127.0.0.1', () => {
    socket.write(rawRequest, () => resolveFlushed());
  });
  const closed = new Promise<void>((resolve) => {
    socket.once('error', () => undefined);
    socket.once('close', () => {
      closedState = true;
      resolveFlushed();
      resolve();
    });
  });
  return {
    flushed,
    closed,
    settledBeforeDestroy: () => closedState,
    destroy: () => socket.destroy(),
  };
}

describe('body upload cut by the client', () => {
  const BODY_CUT_PATH = '/v1/x-body-cut';
  const BODY_MARKER_MS = 29_123;
  let routeHandle: ServerHandle | undefined;
  let abortWaitingHandler: () => void = () => undefined;

  afterEach(async () => {
    abortWaitingHandler();
    abortWaitingHandler = () => undefined;
    await routeHandle?.stop();
    routeHandle = undefined;
    vi.restoreAllMocks();
  });

  async function bootBodyCut(onWaitDisconnect: () => void = () => undefined) {
    const bodyRoot = makeRoot('body-cut');
    const route: AddonRoute = {
      path: BODY_CUT_PATH,
      storeReady: 'keyWrites',
      handler: async ({ ctx, body }) => {
        if (body['mode'] === 'wait-disconnect') {
          onWaitDisconnect();
          await new Promise<never>((_resolve, reject) => {
            const fail = () => reject(new Error('unrelated failure after disconnect'));
            abortWaitingHandler = fail;
            if (ctx.signal?.aborted) {
              fail();
              return;
            }
            ctx.signal?.addEventListener('abort', fail, { once: true });
          });
        }
        throw new Error('unrelated handler error');
      },
    };
    routeHandle = await serve({
      hippoRoot: bodyRoot,
      host: '127.0.0.1',
      port: 0,
      rateLimits: { perCaller: 'off', perAddress: 'off' },
      routes: [route],
    });
    return { server: routeHandle, localKey: readLocalKey(bodyRoot) };
  }

  it('logs a client-gone trail line with no failure line when a client cuts a POST body upload, and still logs a connected failure in the same handler', async () => {
    vi.stubEnv('HIPPO_BODY_TIMEOUT_MS', String(BODY_MARKER_MS));
    const { server, localKey } = await bootBodyCut();
    const stderrLines = captureStderrLines();
    const readStarted = waitForReadBodyStart(BODY_MARKER_MS);
    const partialRequest =
      `POST ${BODY_CUT_PATH} HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n` +
      `Authorization: Bearer ${localKey}\r\nContent-Type: application/json\r\nContent-Length: 200\r\n\r\n{"partial":`;
    const client = openBodySocket(server.port, partialRequest);
    try {
      await Promise.race([Promise.all([readStarted, client.flushed]), client.closed]);
      expect(client.settledBeforeDestroy()).toBe(false);
    } finally {
      client.destroy();
      await client.closed;
    }
    await waitFor(
      () =>
        stderrLines.some(
          (line) =>
            line.includes('request ended after its client closed the connection') &&
            line.includes(`route=${BODY_CUT_PATH}`) &&
            line.includes('errorClass=ClientGoneError'),
        ),
      { what: 'client-gone trail line after mid-body disconnect' },
    );
    expect(
      stderrLines.filter(
        (line) => line.includes(' failed: ') || line.includes('request failed after its client closed the connection'),
      ),
    ).toEqual([]);

    const beforeFailure = stderrLines.length;
    const res = await fetch(`${server.url}${BODY_CUT_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${localKey}` },
      body: '{}',
    });
    expect(res.status).toBe(500);
    const failureLines = stderrLines.slice(beforeFailure);
    expect(failureLines.some((line) => line.includes(`POST ${BODY_CUT_PATH} failed: unrelated handler error`))).toBe(
      true,
    );
    expect(
      failureLines.filter((line) => line.includes('request ended after its client closed the connection')),
    ).toEqual([]);
  });

  it('logs a late failure rather than client-gone when the client disconnects after the body before an unrelated error in the same handler', async () => {
    let notifyEntered: () => void = () => undefined;
    const enteredHandler = new Promise<void>((resolve) => {
      notifyEntered = resolve;
    });
    const { server, localKey } = await bootBodyCut(notifyEntered);
    const stderrLines = captureStderrLines();
    const payload = JSON.stringify({ mode: 'wait-disconnect' });
    const fullRequest =
      `POST ${BODY_CUT_PATH} HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n` +
      `Authorization: Bearer ${localKey}\r\nContent-Type: application/json\r\n` +
      `Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`;
    const client = openBodySocket(server.port, fullRequest);
    try {
      await Promise.race([Promise.all([enteredHandler, client.flushed]), client.closed]);
      expect(client.settledBeforeDestroy()).toBe(false);
    } finally {
      client.destroy();
      await client.closed;
    }
    await waitFor(
      () =>
        stderrLines.some(
          (line) =>
            line.includes('request failed after its client closed the connection') &&
            line.includes(`route=${BODY_CUT_PATH}`) &&
            line.includes('failureStatus=500'),
        ),
      { what: 'late failure warn line after post-body disconnect' },
    );
    expect(stderrLines.filter((line) => line.includes('request ended after its client closed the connection'))).toEqual(
      [],
    );
  });
});

const servers: Server[] = [];
const sockets: Socket[] = [];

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
