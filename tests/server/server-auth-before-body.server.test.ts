// No unauthenticated caller can make the server buffer a large body or wait long for one: every keyed route checks
// the credential before it reads. The two webhook routes take no API key, so they check the signing secret and the signature headers first.

import type { JsonValue } from '../../src/base/util/json.js';
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { Agent, createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { makeRoot } from '../_helpers/make-root.js';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { createApiKey, revokeApiKey } from '../../src/store/sqlite/keys/auth.js';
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

/** Longer than the server waits for a body before it checks the caller again. */
const SLOW_MS = 1_300;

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

/** Sends a POST but for its last bytes; `finish` sends those and answers the status line. */
async function openPost(port: number, path: string, key: string, body: JsonValue) {
  const text = JSON.stringify(body);
  const socket = connect(port, '127.0.0.1');
  const status = new Promise<string>((resolve, reject) => {
    socket.once('data', (chunk) => {
      resolve(chunk.toString('utf8').split('\r\n')[0]!);
      socket.destroy();
    });
    socket.on('error', reject);
  });
  socket.write(
    `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${key}\r\n` +
      `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text.slice(0, 5)}`,
  );
  return {
    finish: () => {
      socket.write(text.slice(5));
      return status;
    },
  };
}

describe.skipIf(needsHippoDb('db'))('a key revoked while the body of its request is on the way', () => {
  it('ends the request with 401, and a key that still stands gets its answer', async () => {
    const root = makeRoot('revoked-mid-body');
    const handle = await serveKeyed({ hippoRoot: root, port: 0 });
    onTestFinished(() => handle.stop());
    const db = openHippoDb(root);
    const mint = (label: string) => createApiKey(db, { tenantId: 'default', label, role: 'member' });
    const [gone, kept] = [mint('gone'), mint('kept')];
    const note = { content: 'the late write of a slow client' };
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    // A first request proves each key, so the ones below pass auth well before the revoke.
    for (const { plaintext } of [gone, kept]) {
      const headers = { authorization: `Bearer ${plaintext}` };
      expect((await fetch(`${handle.url}/v1/graph`, { headers })).status).toBe(200);
    }
    const open = await Promise.all([
      openPost(handle.port, '/v1/memories', gone.plaintext, note),
      openPost(handle.port, '/mcp', gone.plaintext, list),
      openPost(handle.port, '/v1/memories', kept.plaintext, note),
    ]);
    await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
    revokeApiKey(db, gone.keyId);
    closeHippoDb(db);
    expect(await Promise.all(open.map((request) => request.finish()))).toEqual([
      'HTTP/1.1 401 Unauthorized',
      'HTTP/1.1 401 Unauthorized',
      'HTTP/1.1 200 OK',
    ]);
  });
});

describe('a sign-in resolver and the second check', () => {
  /** Answers the scopes in the other order on every second call. */
  async function withResolver() {
    let calls = 0;
    const handle = await serve({
      hippoRoot: makeRoot('second-check'),
      port: 0,
      rateLimits: { perCaller: 'off', perAddress: 'off' },
      authResolver: async () => {
        const scopes = ['slack:private:C1', 'slack:private:C2'];
        return { tenantId: 'default', subject: 'ann', role: 'member', scopes: ++calls % 2 ? scopes : scopes.reverse() };
      },
    });
    onTestFinished(() => handle.stop());
    return { handle, calls: () => calls };
  }

  it('asks once for a request whose body comes at once', async () => {
    const { handle, calls } = await withResolver();
    const res = await fetch(`${handle.url}/v1/memories`, {
      method: 'POST',
      headers: { authorization: 'Bearer signed-in', 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'the spare pump is in hall nine' }),
    });
    expect([res.status, calls()]).toEqual([200, 1]);
  });

  it('asks again after a slow body, and takes the same scopes in another order', async () => {
    const { handle, calls } = await withResolver();
    const open = await openPost(handle.port, '/v1/memories', 'signed-in', {
      content: 'the spare valve is in hall ten',
    });
    await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
    expect([await open.finish(), calls()]).toEqual(['HTTP/1.1 200 OK', 2]);
  });
});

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

  it('a client that sent a body past the cap to its end sends its next request on the same connection', async () => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    onTestFinished(() => agent.destroy());
    const ports: Array<number | undefined> = [];
    const post = (body: string): Promise<number | undefined> =>
      new Promise((resolve, reject) => {
        const req = request(`${handle.url}/v1/memories`, {
          method: 'POST',
          agent,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${readLocalKey(root)}` },
        });
        req.on('error', reject);
        req.on('response', (res) => {
          ports.push(res.socket.localPort);
          res.resume().on('end', () => resolve(res.statusCode));
        });
        req.end(body);
      });

    // Both at once, so the second waits for the connection and takes it the moment it is free.
    const replies = await Promise.allSettled([post('x'.repeat(2 * 1024 * 1024)), post('no JSON')]);
    const answers = replies.map((reply) => (reply.status === 'fulfilled' ? reply.value : String(reply.reason)));
    expect([...answers, ports[0] === ports[1]]).toEqual([413, 400, true]);
  });

  it('refused uploads on one connection leave no listener on it', async () => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const warnings: string[] = [];
    const onWarning = (warning: Error): void => void warnings.push(warning.name);
    process.on('warning', onWarning);
    onTestFinished(() => {
      process.off('warning', onWarning);
      agent.destroy();
    });
    const ports = new Set<number | undefined>();
    // Node warns at the eleventh listener for one event on one socket.
    for (let i = 0; i < 12; i++) {
      await new Promise<void>((resolve, reject) => {
        const headers = { 'content-type': 'application/json', authorization: `Bearer ${readLocalKey(root)}` };
        const req = request(`${handle.url}/v1/memories`, { method: 'POST', agent, headers });
        req.on('error', reject);
        req.on('response', (res) => {
          ports.add(res.socket.localPort);
          res.resume().on('end', resolve);
        });
        req.end('x'.repeat(1_100_000));
      });
    }
    expect([ports.size, warnings]).toEqual([1, []]);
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
  let routeHandle: ServerHandle | undefined;
  let abortWaitingHandler: () => void = () => undefined;

  afterEach(async () => {
    abortWaitingHandler();
    abortWaitingHandler = () => undefined;
    await routeHandle?.stop();
    routeHandle = undefined;
    vi.restoreAllMocks();
  });

  async function bootBodyCut(onWaitDisconnect: () => void) {
    const bodyRoot = makeRoot('body-cut');
    const route: AddonRoute = {
      path: BODY_CUT_PATH,
      storeReady: 'keyWrites',
      handler: async ({ ctx }) => {
        onWaitDisconnect();
        return new Promise<never>((_resolve, reject) => {
          const fail = () => reject(new Error('unrelated failure after disconnect'));
          abortWaitingHandler = fail;
          if (ctx.signal?.aborted) {
            fail();
            return;
          }
          ctx.signal?.addEventListener('abort', fail, { once: true });
        });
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

async function partialBodyRead() {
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
    req.once('data', () => chunkSeen());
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

  it('rejects with ClientGoneError when the client destroys its socket after a partial body', async () => {
    const { socket, result } = await partialBodyRead();
    socket.destroy();
    expect(await result).toBeInstanceOf(ClientGoneError);
  });
});
