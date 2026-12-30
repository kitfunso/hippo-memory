import type { IncomingMessage, ServerResponse } from 'node:http';
import { tryParseUrl } from '../../base/util/net.js';
import {
  BodyTimeoutError,
  BodyTooLargeError,
  ClientGoneError,
} from '../../base/errors/http-errors.js';
import { errorCode } from '../../base/util/log.js';
import { MAX_BODY_BYTES } from '../../base/util/limits.js';
import type { OnSourceAccessChange } from '../connectors/source-access.js';

// Leaf module shared by server.ts and the connector webhook receivers; it must not import either.

// node:http header values are `string | string[] | undefined` (never a bare unknown), so this gets
// its own predicate rather than reusing isJsonString.
export function isHeaderString(value: string | string[] | undefined): value is string {
  return typeof value === 'string';
}

function sizeLabel(bytes: number): string {
  return bytes % (1024 * 1024) === 0
    ? `${bytes / (1024 * 1024)}MB`
    : `${Math.ceil(bytes / 1024)}KB`;
}

// How long a refused upload is still read and discarded after its reply, so a client that never
// stops, or never sends the rest, cannot hold the socket.
const REFUSED_UPLOAD_LINGER_MS = 2000;

export const JSON_HEADERS = { 'content-type': 'application/json' } as const;

/** Serialises before the head goes out, so a body that is not JSON still reaches the caller's
 * error reply. */
export function sendJson<T>(res: ServerResponse, status: number, body: T): void {
  const text = JSON.stringify(body);
  if (text === undefined) throw new Error('response body is not JSON');
  // A reply can carry memory text or keys; a route that set its own Cache-Control keeps it.
  if (!res.hasHeader('cache-control')) res.setHeader('cache-control', 'no-store');
  res.writeHead(status, JSON_HEADERS);
  res.end(text);
}

const DEFAULT_BODY_DEADLINE_MS = 30_000;

/**
 * How long any route waits for a request body, so a client that sends headers and then stalls
 * cannot hold a request open: 30 s, or the HIPPO_BODY_TIMEOUT_MS value the root read.
 */
export function bodyDeadlineMs(configured?: number): number {
  return configured ?? DEFAULT_BODY_DEADLINE_MS;
}

export interface ReadBodyOptions {
  /** Defaults to 1 MB. */
  maxBytes?: number;
  /** Fails with BodyTimeoutError when the whole body has not arrived by then; defaults to 30 s. */
  deadlineMs?: number;
}

/** The body as UTF-8 text, under readBodyBytes' limits. */
export async function readBody(
  req: IncomingMessage,
  options: ReadBodyOptions = {},
): Promise<string> {
  return (await readBodyBytes(req, options)).toString('utf8');
}

const CLIENT_ABORTED_BODY = 'the client closed the connection before the body arrived';

function isClientDisconnectError(err: Error): boolean {
  const code = errorCode(err);
  return code === 'ECONNRESET' || code === 'ECONNABORTED' || err.message === 'aborted';
}

function normalizeBodyError(err: Error): Error {
  return isClientDisconnectError(err) ? new ClientGoneError(CLIENT_ABORTED_BODY) : err;
}

function earlyBodyFailure(req: IncomingMessage): Error | undefined {
  if (req.errored instanceof Error) return normalizeBodyError(req.errored);
  if (req.aborted) return new ClientGoneError(CLIENT_ABORTED_BODY);
  if ((req.destroyed || req.closed) && !req.complete && !req.readableEnded) {
    return new ClientGoneError(CLIENT_ABORTED_BODY);
  }
  return undefined;
}

function incompleteBodyError(req: IncomingMessage): Error {
  return req.errored instanceof Error
    ? normalizeBodyError(req.errored)
    : new ClientGoneError(CLIENT_ABORTED_BODY);
}

function readBodyStream(
  req: IncomingMessage,
  maxBytes: number,
  deadlineMs: number,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const stop = (): void => {
      clearTimeout(timer);
      req.off('data', onData).off('end', onEnd).off('aborted', onAbort).off('close', onClose);
    };
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      stop();
      chunks.length = 0;
      reject(err);
    };
    const onData = (chunk: Buffer): void => {
      total += chunk.length;
      if (total <= maxBytes) chunks.push(chunk);
      else fail(new BodyTooLargeError(`request body exceeds ${sizeLabel(maxBytes)}`));
    };
    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      stop();
      resolve(Buffer.concat(chunks));
    };
    const onAbort = (): void => fail(incompleteBodyError(req));
    const onClose = (): void => {
      if (!req.complete && !req.readableEnded) fail(incompleteBodyError(req));
    };
    const onError = (err: Error): void => fail(normalizeBodyError(err));
    const timer = setTimeout(
      () => fail(new BodyTimeoutError(`request body not received within ${deadlineMs} ms`)),
      deadlineMs,
    );
    req.on('data', onData).once('end', onEnd).once('aborted', onAbort).once('close', onClose);
    req.on('error', onError);
  });
}

function readBodyBytes(
  req: IncomingMessage,
  { maxBytes = MAX_BODY_BYTES, deadlineMs = bodyDeadlineMs() }: ReadBodyOptions = {},
): Promise<Buffer> {
  const early = earlyBodyFailure(req);
  if (early !== undefined) return Promise.reject(early);
  return readBodyStream(req, maxBytes, deadlineMs);
}

// The reply left the connection open for the client's next request, so a body that ends in time keeps it;
// a close with bytes unread would also reset it before the client reads the reply (RFC 9112 9.6).
export function closeUnlessBodyEnds(req: IncomingMessage): void {
  const { socket } = req;
  req.resume();
  if (req.complete) return;
  const timer = setTimeout(() => socket.destroy(), REFUSED_UPLOAD_LINGER_MS);
  timer.unref();
  // The request closes at the end of its body and with its socket; a listener on the socket would outlive it.
  req.once('close', () => clearTimeout(timer));
}

// Any other Host on a loopback socket is DNS rebinding: a hostile page resolved to 127.0.0.1.
export const LOOPBACK_HOST_HEADER = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

/** True for a request on a TLS socket. The module loads here, as every CLI verb imports this file. */
export function cameOverTls(req: IncomingMessage): boolean {
  return req.socket instanceof process.getBuiltinModule('node:tls').TLSSocket;
}

/** A browser request sent by another site. Non-browser clients send neither header and pass.
 * `scheme` is the page's own: the socket's, unless a proxy the operator named ends the TLS. */
export function isCrossSite(
  req: IncomingMessage,
  scheme: 'http:' | 'https:' = cameOverTls(req) ? 'https:' : 'http:',
): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return true;
  const origin = req.headers.origin;
  if (origin === undefined) return false;
  const url = tryParseUrl(origin);
  // Never a forwarded scheme: a page served over http must not drive an https listener.
  return url?.protocol !== scheme || url.host !== req.headers.host;
}

/** Per-request values a connector webhook receiver reads; ServeOptions and the /v1 RouteRequest
 * both satisfy it. */
export interface WebhookRequest {
  req: IncomingMessage;
  res: ServerResponse;
  opts: {
    hippoRoot: string;
    webhookBodyDeadlineMs?: number;
    onSourceAccessChange?: OnSourceAccessChange;
  };
}

// A webhook route takes no key, so anyone holding a signature header could otherwise keep a socket
// open with a body that never ends.
const WEBHOOK_BODY_DEADLINE_MS = 10_000;

/**
 * Call before refusing a webhook unread: a caller that does not finish its body soon after the reply
 * loses the socket, as it does after a 413.
 */
export function closeIfBodyUnread({ req, res }: WebhookRequest): void {
  res.once('finish', () => {
    closeUnlessBodyEnds(req);
  });
}

/**
 * A webhook's raw bytes, exactly as sent, for the receiver's HMAC check; call it only once a secret
 * is configured and the signature headers are present.
 */
export function readWebhookBody({ req, opts }: WebhookRequest): Promise<Buffer> {
  return readBodyBytes(req, { deadlineMs: opts.webhookBodyDeadlineMs ?? WEBHOOK_BODY_DEADLINE_MS });
}
