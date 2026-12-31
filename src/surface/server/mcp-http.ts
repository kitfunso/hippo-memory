// MCP over HTTP: POST /mcp and the GET /mcp/stream SSE keepalive.
import {
  envBodyTimeoutMs,
  envMcpSseHeartbeatMs,
  envMcpSseMaxAgeSec,
  envMcpSseMaxStreams,
} from '../../base/util/env.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '../../api/index.js';
import { sharedStoreOf } from '../../api/types.js';
import {
  handleMcpRequest,
  mcpErrorResponse,
  type McpContext,
  type McpRequest,
} from '../mcp/server.js';
import { HttpError, rethrowIfRequestExpired } from '../../base/errors/http-errors.js';
import { bodyDeadlineMs, readBody, sendJson } from '../http/http-util.js';
import { errorFields, log } from '../../base/util/log.js';
import { callName, PROTOCOL_VERSIONS } from '../mcp/protocol.js';
import {
  errorReply,
  HEADER_MISMATCH,
  METHOD_NOT_FOUND,
  type McpResponse,
} from '../mcp/json-rpc.js';
import {
  MODERN_VERSION,
  modernRefusal,
  requestVersion,
  unsupportedVersion,
} from '../mcp/modern.js';
import { assertCallerProject } from '../../base/scope/project-identity.js';
import type { CallerProject } from '../../api/prompt-hook.js';
import { buildContextWithAuth, heartbeatVerdict, readAuthHeader, requireAuth } from './auth.js';
import { recheckAfterBody } from './body-recheck.js';
import { clientLimitKey } from './client-ip.js';
import { withOAuthChallenge } from './oauth-resource.js';
import { endReply, noteAccess, writeChunk } from './request.js';
import type { ResolvedServeOptions } from './types.js';
import { type JsonValue, isJsonString, isJsonObject, tryParseJson } from '../../base/util/json.js';
import { tryDecodeUri } from '../../base/util/expected-errors.js';
import { blockHash } from '../../base/util/token-text.js';
import { MINUTE_MS } from '../../base/util/time.js';

const DEFAULT_SSE_HEARTBEAT_MS = MINUTE_MS;
const DEFAULT_SSE_MAX_AGE_SEC = 3600;

// MCP-over-HTTP/SSE: POST /mcp answers a JSON-RPC request synchronously; GET /mcp/stream is a
// keepalive-only SSE stream (`: ping` every DEFAULT_SSE_HEARTBEAT_MS, 60 s) in v1. Both dispatch to
// handleMcpRequest as stdio does. Auth matches /v1/* (Bearer via `requireAuth`); an SSE stream is
// checked at open and again before every ping. With serve's oauth set, a POST /mcp 401 names the
// protected-resource metadata; the stream's 401 stays bare.

// Percent-encoded by the client, so any lowercase Unicode name fits a Latin-1 header.
const HEADER_PIECE = /^[A-Za-z0-9\-_.!~*'()%]+$/;

function decodeHeaderPiece(raw: string, header: string): string {
  if (!HEADER_PIECE.test(raw)) {
    throw new HttpError(400, `${header} must be percent-encoded, with no empty names`);
  }
  const decoded = tryDecodeUri(raw);
  if (decoded === undefined) throw new HttpError(400, `${header} holds a bad percent escape`);
  return decoded;
}

/** On a shared store, the caller's project from X-Hippo-Project and the comma-separated
 * X-Hippo-Project-Aliases; any other store ignores both. */
export function callerProjectFromHeaders(
  req: IncomingMessage,
  shared: boolean,
): CallerProject | undefined {
  if (!shared) return undefined;
  const names = req.headersDistinct['x-hippo-project'];
  const aliasHeaders = req.headersDistinct['x-hippo-project-aliases'];
  if (names === undefined) {
    if (aliasHeaders !== undefined) {
      throw new HttpError(400, 'X-Hippo-Project-Aliases needs X-Hippo-Project');
    }
    return undefined;
  }
  if (names.length > 1 || (aliasHeaders?.length ?? 0) > 1) {
    throw new HttpError(400, 'send X-Hippo-Project and X-Hippo-Project-Aliases once each');
  }
  const name = decodeHeaderPiece(names[0]!, 'X-Hippo-Project');
  const rawAliases = aliasHeaders?.[0] ?? '';
  const aliases =
    rawAliases === ''
      ? []
      : rawAliases.split(',').map((a) => decodeHeaderPiece(a, 'X-Hippo-Project-Aliases'));
  assertCallerProject({ name, aliases });
  return { name, legacyName: name, aliases };
}

function mcpContextFor(
  ctx: Context,
  opts: ResolvedServeOptions,
  project?: CallerProject,
): McpContext {
  const mcpCtx: McpContext = {
    hippoRoot: opts.hippoRoot,
    tenantId: ctx.tenantId,
    // McpContext.actor stays string; extract subject at the boundary.
    actor: ctx.actor.subject,
    // The caller's real role: MCP tools must not run a member key as admin.
    role: ctx.actor.role,
    scopes: ctx.actor.scopes,
    viaAuthResolver: ctx.actor.viaAuthResolver,
    hostAdmin: ctx.actor.hostAdmin,
    localKey: ctx.actor.localKey,
    owner: ctx.actor.owner,
    clientKey: ctx.clientKey,
    window: ctx.window,
    signal: ctx.signal,
    store: ctx.store,
    storeFor: opts.storeFor,
    tools: opts.mcpTools,
    config: ctx.config,
    reach: ctx.reach,
    callers: ctx.callers,
    infra: ctx.infra,
    detached: ctx.detached,
    projectWriteGate: ctx.projectWriteGate,
    projectWriteGateTimeoutMs: ctx.projectWriteGateTimeoutMs,
  };
  if (project !== undefined) mcpCtx.project = project;
  return mcpCtx;
}

// The spec tells servers to assume this older version when the header is missing, so a client may send it.
const HEADER_VERSIONS: readonly string[] = [...PROTOCOL_VERSIONS, '2025-03-26'];

/** A header value; the spec wraps text that a plain header cannot carry in `=?base64?...?=`. */
function headerText(req: IncomingMessage, name: string): string | undefined {
  const sent = req.headers[name]?.toString();
  const wrapped = sent === undefined ? null : /^=\?base64\?(.*)\?=$/.exec(sent);
  return wrapped ? Buffer.from(wrapped[1]!, 'base64').toString('utf8') : sent;
}

/** In the newest version headers repeat the body, so a gateway can route on what the server runs. */
function headerMismatch(req: IncomingMessage, rpc: McpRequest): McpResponse | undefined {
  const inBody = {
    'MCP-Protocol-Version': requestVersion(rpc),
    'Mcp-Method': rpc.method,
    ...(rpc.method === 'tools/call' && { 'Mcp-Name': rpc.params?.name }),
  };
  const wrong = Object.entries(inBody).find(
    ([name, value]) => headerText(req, name.toLowerCase()) !== value,
  );
  if (wrong === undefined) return undefined;
  const reason = `Header mismatch: ${wrong[0]} is missing or differs from the body`;
  return errorReply(rpc.id, HEADER_MISMATCH, reason);
}

/** The error a 400 carries when the request breaks the rules of its protocol version. */
function versionRefusal(req: IncomingMessage, rpc: McpRequest): McpResponse | undefined {
  const header = req.headers['mcp-protocol-version']?.toString();
  const named = requestVersion(rpc) !== undefined;
  if (!named && header !== MODERN_VERSION) {
    const known = header === undefined || HEADER_VERSIONS.includes(header);
    return known ? undefined : unsupportedVersion(rpc.id, header);
  }
  // The spec sets no header rule for a notification, and a client puts no version in its body.
  if (rpc.method.startsWith('notifications/')) return undefined;
  return (named ? headerMismatch(req, rpc) : undefined) ?? modernRefusal(rpc);
}

export async function handleMcpPost(
  req: IncomingMessage,
  res: ServerResponse,
  opts: ResolvedServeOptions,
): Promise<void> {
  // Same Context the /v1/* routes use, so tool calls inherit the bound hippoRoot and the auth-resolved tenantId/actor;
  // else executeTool walks from cwd and reads HIPPO_TENANT, dropping a valid Bearer for tenant B to the env's tenant.
  const ctx = await withOAuthChallenge(req, res, opts.oauthChallenge, () =>
    buildContextWithAuth(req, opts),
  );
  noteAccess(req, { tenant: ctx.tenantId });
  const project = callerProjectFromHeaders(req, sharedStoreOf(ctx));
  await answerMcp(req, res, (rpc) => handleMcpRequest(rpc, mcpContextFor(ctx, opts, project)));
}

/** Answers a POST /mcp whose caller is known: reads the body, holds it to its protocol version, and sends what `run`
 * gives. */
export async function answerMcp(
  req: IncomingMessage,
  res: ServerResponse,
  run: (rpc: McpRequest) => Promise<McpResponse | null>,
): Promise<void> {
  const raw = await readBody(req, { deadlineMs: bodyDeadlineMs(envBodyTimeoutMs()) });
  await recheckAfterBody(req);
  const mcpReq = tryParseJson(raw);
  if (mcpReq === undefined) throw new HttpError(400, 'invalid JSON-RPC body');
  if (!isJsonObject(mcpReq) || !isJsonString(mcpReq.method)) {
    throw new HttpError(400, 'JSON-RPC body must include a method string');
  }
  // SAFETY: validated above as a plain JSON object with a string method; the other McpRequest wire
  // fields (jsonrpc, id, params) are checked or defaulted in handleMcpRequest.
  const rpcReq = mcpReq as McpRequest & Record<string, JsonValue>;
  const refusal = versionRefusal(req, rpcReq);
  if (refusal !== undefined) {
    sendJson(res, 400, refusal);
    return;
  }
  let mcpRes;
  try {
    mcpRes = await run(rpcReq);
  } catch (err) {
    rethrowIfRequestExpired(err);
    mcpRes = mcpErrorResponse(rpcReq.id, err, undefined, callName(rpcReq));
  }
  if (mcpRes === null) {
    // Notification — no body, 202 Accepted.
    res.writeHead(202);
    endReply(res);
    return;
  }
  const unknownMethod =
    requestVersion(rpcReq) !== undefined && mcpRes.error?.code === METHOD_NOT_FOUND;
  sendJson(res, unknownMethod ? 404 : 200, mcpRes);
}

// Each open stream holds a socket and a timer, so one key gets a bounded number.
const DEFAULT_MAX_STREAMS_PER_CLIENT = 8;

/** The bucket a stream counts against: a hash of the bearer token, else the client IP. */
function streamSlotKey(req: IncomingMessage): string {
  const auth = readAuthHeader(req);
  if (auth.kind === 'bearer') return `key:${blockHash(auth.token)}`;
  return `ip:${clientLimitKey(req)}`;
}

/** Takes a stream slot or throws 429; the slot is released once, when the response closes. */
function acquireStreamSlot(
  req: IncomingMessage,
  res: ServerResponse,
  slots: Map<string, number>,
): void {
  const max = envMcpSseMaxStreams() ?? DEFAULT_MAX_STREAMS_PER_CLIENT;
  const key = streamSlotKey(req);
  const open = slots.get(key) ?? 0;
  if (open >= max) {
    throw new HttpError(
      429,
      `too many open streams for this client (limit ${max}); close one first`,
      60,
    );
  }
  slots.set(key, open + 1);
  res.once('close', () => {
    const left = (slots.get(key) ?? 1) - 1;
    if (left > 0) slots.set(key, left);
    else slots.delete(key);
  });
}

export async function handleMcpStream(
  req: IncomingMessage,
  res: ServerResponse,
  opts: ResolvedServeOptions,
  streamSlots: Map<string, number>,
): Promise<void> {
  await requireAuth(req, opts);
  // An async resolver can outlive the client; 'close' has already fired, so no timer may start.
  if (req.destroyed || res.destroyed || req.socket.destroyed) return;
  acquireStreamSlot(req, res, streamSlots);
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  // Initial ping so smoke tests can confirm the stream is live without waiting for the first
  // keepalive interval.
  res.write(': ping\n\n');

  // SSE hardening: the heartbeat re-validates the bearer (MCP_SSE_HEARTBEAT_MS, default 60000) and
  // closes with 'auth_revoked' if the key was revoked or rotated; MCP_SSE_MAX_AGE_SEC (default
  // 3600) ends it as 'max_age_exceeded'.
  keepStreamAlive(req, res, opts);
}

function keepStreamAlive(
  req: IncomingMessage,
  res: ServerResponse,
  opts: ResolvedServeOptions,
): void {
  const heartbeatMs = envMcpSseHeartbeatMs() ?? DEFAULT_SSE_HEARTBEAT_MS;
  const maxAgeMs = (envMcpSseMaxAgeSec() ?? DEFAULT_SSE_MAX_AGE_SEC) * 1000;
  const startedAt = Date.now();
  const beat = newStreamBeat(res, () => clearInterval(ping));
  const ping = setInterval(() => {
    if (beat.closed) {
      clearInterval(ping);
      return;
    }
    if (Date.now() - startedAt >= maxAgeMs) {
      beat.closeWith('max_age_exceeded');
      clearInterval(ping);
      return;
    }
    if (beat.checking) return;
    beat.checking = true;
    checkHeartbeat(req, res, opts, beat);
  }, heartbeatMs);
  // Don't keep the event loop alive just for this timer; the server's listener already does that,
  // and tests want the process to exit cleanly.
  if (ping.unref instanceof Function) ping.unref();
  // res 'close' covers an early socket drop that req 'close' can miss.
  res.on('close', () => {
    beat.closed = true;
    clearInterval(ping);
  });
}

/** One stream's heartbeat state, shared by its timer and the auth check each tick starts. */
interface StreamBeat {
  closed: boolean;
  checking: boolean;
  readonly closeWith: (reason: string) => void;
  /** Stops the heartbeat timer. */
  readonly stop: () => void;
}

function newStreamBeat(res: ServerResponse, stop: () => void): StreamBeat {
  const beat: StreamBeat = {
    closed: false,
    checking: false,
    closeWith: (reason) => {
      if (beat.closed) return;
      beat.closed = true;
      endStreamWithReason(res, reason);
    },
    stop,
  };
  return beat;
}

function checkHeartbeat(
  req: IncomingMessage,
  res: ServerResponse,
  opts: ResolvedServeOptions,
  beat: StreamBeat,
): void {
  heartbeatVerdict(req, opts)
    .then((verdict) => {
      beat.checking = false;
      if (!beat.closed && verdict === 'unavailable') {
        log.warn('heartbeat tick skipped: auth check unavailable');
      }
      if (beat.closed || verdict === 'unavailable') return;
      if (verdict === 'revoked') {
        beat.closeWith('auth_revoked');
        beat.stop();
        return;
      }
      if (!writePing(res)) beat.stop();
    })
    .catch((err) => {
      // Without the reset `checking` stays true and the heartbeat never runs again.
      beat.checking = false;
      log.warn('heartbeat tick failed', errorFields(err));
    });
}

/** False when the client hung up, so the caller stops pinging a dead socket. */
function writePing(res: ServerResponse): boolean {
  return writeChunk(res, ': ping\n\n');
}

function endStreamWithReason(res: ServerResponse, reason: string): void {
  // A socket that refused the write is already logged; end() on it would only log the same failure
  // again.
  if (writeChunk(res, `event: closed\ndata: ${JSON.stringify({ reason })}\n\n`)) endReply(res);
  else res.destroy();
}
