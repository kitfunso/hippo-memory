import { envTenant } from '../../base/util/env.js';
import type { IncomingMessage } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { noteAdmission } from './body-recheck.js';
import { errorFields, errorMessage, log, type LogFields } from '../../base/util/log.js';
import { LOCAL_KEY_SUBJECT } from './local-key.js';
import { API_KEY_PREFIX, type VerifiedApiKey } from '../../base/scope/api-key.js';
import { type Actor, type Context, contextReach, ownerOrSubject } from '../../api/index.js';
import { HttpError } from '../../base/errors/http-errors.js';
import { REMOVED_ID } from '../../base/scope/actor.js';
import { roleOrViewer } from '../../base/scope/role.js';
import { isCrossSite, isHeaderString, LOOPBACK_HOST_HEADER } from '../http/http-util.js';
import { MAX_ID_LEN } from '../../base/util/limits.js';
import { tryDecodeUri } from '../../base/util/expected-errors.js';
import { clientKeyOf, clientLimitKey } from './client-ip.js';
import { askKeyGrants } from './key-grants.js';
import { askKeyQuota } from './key-quota.js';
import { noteAccess } from './request.js';
import { LIMITER_MAX_KEYS } from './rate-limit.js';
import type { AuthResolver, ResolvedBearer, ResolvedServeOptions } from './types.js';
import { isJsonString } from '../../base/util/json.js';
import { MINUTE_MS } from '../../base/util/time.js';
import { isLoopbackAddress } from '../../base/util/net.js';
import { deadlineMsOr, withDeadline } from '../../base/util/deadline.js';
import { assertKeyAudience, type KeyAudience } from './key-audience.js';
import { withoutHookAudience } from '../../base/scope/api-key.js';

/** Kept under its old name because src/server.ts publishes it. */
export const isLoopback = isLoopbackAddress;

// A proxy on this host (nginx, Caddy, cloudflared) connects from loopback, so these headers mean
// the caller is not local.
const PROXY_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip',
  'fly-client-ip',
] as const;

function proxyHeaderOf(req: IncomingMessage): string | undefined {
  return PROXY_HEADERS.find((name) => req.headers[name] !== undefined);
}

/**
 * A page in a browser on this machine: another site's request, or a hostile name resolved to
 * loopback (DNS rebinding).
 */
export function isForeignPage(req: IncomingMessage): boolean {
  const host = req.headers.host;
  return (host !== undefined && !LOOPBACK_HOST_HEADER.test(host)) || isCrossSite(req);
}

/** True only for a request made on this machine by its own user: a proxy and a browser page are
 * loopback too, so the socket alone proves nothing. Never the auth boundary (a forwarder such as
 * ssh -L adds no header); it only narrows what a caller that is already keyed or public may see. */
export function isLocalCaller(req: IncomingMessage): boolean {
  return (
    isLoopbackAddress(req.socket.remoteAddress) &&
    proxyHeaderOf(req) === undefined &&
    !isForeignPage(req)
  );
}

/** The 401 a request from this machine with no key gets: the CLI finds the key `hippo serve`
 * wrote, anything else names one. */
const KEY_REQUIRED_MESSAGE =
  'auth required: this server takes no request without an API key. Mint one with `hippo auth create` and send it as ' +
  '"Authorization: Bearer <key>"; the hippo CLI reads HIPPO_API_KEY, else the key `hippo serve` wrote to server.key.';

/** Reads the Authorization header case-insensitively (name and RFC 6750 'Bearer' scheme): {
 * kind: 'absent' }, { kind: 'malformed' } (set but not 'Bearer <token>'), or { kind: 'bearer',
 * token } for a non-empty token. */
type AuthHeader = { kind: 'absent' } | { kind: 'malformed' } | { kind: 'bearer'; token: string };

export function readAuthHeader(req: IncomingMessage): AuthHeader {
  const raw = req.headers['authorization'];
  if (raw === undefined) return { kind: 'absent' };
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!isHeaderString(value) || value.length === 0) {
    return { kind: 'malformed' };
  }
  const space = value.indexOf(' ');
  if (space < 0) return { kind: 'malformed' };
  const scheme = value.slice(0, space);
  const token = value.slice(space + 1).trim();
  if (scheme.toLowerCase() !== 'bearer') return { kind: 'malformed' };
  if (token.length === 0) return { kind: 'malformed' };
  return { kind: 'bearer', token };
}

/** The request's client key, from its bearer when it sends one. */
function requestClientKey(req: IncomingMessage): string {
  const auth = readAuthHeader(req);
  return clientKeyOf(req, auth.kind === 'bearer' ? auth.token : undefined);
}

const WINDOW_ID = /^[0-9a-f]{16}$/;

function soleHeader(req: IncomingMessage, name: string): string | undefined {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

/** The client window and session a request names. A bad value reads as none, never as an error. */
function clientNamesOf(req: IncomingMessage): Pick<Context, 'window' | 'clientSession'> {
  const window = soleHeader(req, 'x-hippo-window');
  const session = tryDecodeUri(soleHeader(req, 'x-hippo-session') ?? '')?.trim();
  const named = session && session.length <= MAX_ID_LEN && !session.includes('\n');
  return {
    window: window && WINDOW_ID.test(window) ? window : undefined,
    clientSession: named ? session : undefined,
  };
}

type AuthOptions = Pick<
  ResolvedServeOptions,
  | 'hippoRoot'
  | 'authResolver'
  | 'authResolverTimeoutMs'
  | 'store'
  | 'reachOf'
  | 'callerLimiter'
  | 'localKey'
  | 'keyVerifier'
  | 'keyMakerCheck'
  | 'keyQuota'
  | 'keyGrants'
  | 'keyGrantsTimeoutMs'
> &
  Partial<Pick<ResolvedServeOptions, 'failedAuthLimiter'>>;

type ContextOptions = AuthOptions &
  Pick<
    ResolvedServeOptions,
    | 'configAt'
    | 'onHippoDb'
    | 'infra'
    | 'detached'
    | 'projectWriteGate'
    | 'projectWriteGateTimeoutMs'
  > &
  Partial<Pick<ResolvedServeOptions, 'callers' | 'signal' | 'ledgerStore'>>;

const RESERVED_ACTOR_NAMES = [
  'api_key',
  'localhost',
  'cli',
  'system',
  'mcp',
  'connector',
  'sleep',
  'post-compact',
  'recall',
  'agent-memories',
  'dashboard',
  'batch',
  'sleep-batch',
  'conformance',
  'quality-repair',
  'builddag',
  'buildentityprofiles',
  REMOVED_ID,
] as const;

/** Add-ons call this to refuse a subject that would collide with a built-in actor. */
export function isReservedActor(subject: string): boolean {
  const lower = subject.toLowerCase();
  return RESERVED_ACTOR_NAMES.some((n) => lower === n || lower.startsWith(`${n}:`));
}

// C0, DEL, Unicode format characters (zero-width, bidi) and the line and paragraph separators all
// hide in a log line.
const HIDDEN_CHAR = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

function hasControlChar(s: string): boolean {
  return HIDDEN_CHAR.test(s);
}

// Ample for a member of hundreds of private channels, one scope each; past it the answer is
// refused, never cut short.
const MAX_RESOLVED_SCOPES = 1024;

// SHORTCUT: one line per process, so a resolver with a typo cannot flood the log; no per-tenant count.
let roleCoercionWarned = false;

function warnRoleCoerced(): void {
  if (roleCoercionWarned) return;
  roleCoercionWarned = true;
  log.warn(
    'auth resolver returned no role or one outside viewer, member and admin; read it as viewer',
  );
}

/** The scope list a resolver answered: its strings, none when it is no array, null when too big. */
function resolvedScopes(list: readonly string[] | undefined): string[] | undefined | null {
  if (!Array.isArray(list)) return undefined;
  if (list.length > MAX_RESOLVED_SCOPES) return null;
  const kept = list.filter((s) => isJsonString(s));
  return kept.some((s) => s.length > MAX_ID_LEN) ? null : kept;
}

/** Core owns the checks so a resolver cannot mint an actor that collides with a built-in one. */
function sanitiseResolved(r: ResolvedBearer): ResolvedBearer | null {
  // Each field is read once: a getter on plugin code could answer differently the second time.
  const { tenantId, subject, role, scopes, reviewScopes } = r;
  // A resolver is plugin code, so the runtime checks hold even though the static types say string.
  if (!isJsonString(tenantId) || tenantId.trim().length === 0) return null;
  // Core reserves `__`-prefixed tenants (`__host__`, `__unroutable__`).
  const tenant = tenantId.trim();
  if (tenant.startsWith('__') || tenant.length > MAX_ID_LEN || hasControlChar(tenant)) return null;
  if (!isJsonString(subject) || subject.length < 1 || subject.length > MAX_ID_LEN) return null;
  // Padding would let "system " pass the reserved-name check yet read as `system` in an audit log.
  if (hasControlChar(subject) || subject !== subject.trim()) return null;
  if (isReservedActor(subject)) return null;
  const clean: ResolvedBearer = {
    tenantId: tenant,
    subject,
    role: roleOrViewer(role),
  };
  if (clean.role !== role) warnRoleCoerced();
  const read = resolvedScopes(scopes);
  const review = resolvedScopes(reviewScopes);
  if (read === null || review === null) return null;
  if (read !== undefined) clean.scopes = read;
  if (review !== undefined) clean.reviewScopes = review;
  return clean;
}

/** The fields with `token` cut out of every text, since a plugin may echo it into its message,
 * stack or cause. */
function withoutToken(fields: LogFields, token: string): LogFields {
  return Object.fromEntries(
    Object.entries(fields).map(([k, v]) => [
      k,
      isJsonString(v) ? v.split(token).join('[token]') : v,
    ]),
  );
}

function logResolverFailure<E>(what: string, err: E, token: string): void {
  const message = errorMessage(err).split(token).join('[token]');
  log.error(`auth resolver ${what}: ${message}`, withoutToken(errorFields(err), token));
}

/** 503 when upstream throws or misses the deadline, so a stream heartbeat can tell an outage
 * from a revocation. */
async function askResolver(
  resolver: AuthResolver,
  token: string,
  deadlineMs: number,
): Promise<ResolvedBearer> {
  let resolved: ResolvedBearer | null;
  try {
    resolved = await withDeadline(deadlineMs, (signal) => resolver(token, signal));
  } catch (err) {
    logResolverFailure('threw', err, token);
    throw new HttpError(503, 'auth provider unavailable');
  }
  let clean: ResolvedBearer | null = null;
  try {
    clean = resolved ? sanitiseResolved(resolved) : null;
  } catch (err) {
    // A throwing getter is a resolver bug, not an outage, so it is a 401 like any malformed answer.
    logResolverFailure('threw', err, token);
  }
  if (!clean) throw new HttpError(401, 'invalid api key');
  return clean;
}

/** Set by the core only: sanitiseResolved builds a fresh object, so a resolver cannot claim the
 * tag. */
interface BearerIdentity extends ResolvedBearer {
  viaAuthResolver?: true;
  localKey?: true;
  owner?: string;
}

const DEFAULT_RESOLVER_DEADLINE_MS = 5000;

/** Runs before scrypt and for an unknown, revoked or expired key id; a proven key's re-check and
 * a malformed token never spend a colleague's budget. */
function chargeScryptRun(req: IncomingMessage, opts: AuthOptions): void {
  const limiter = opts.failedAuthLimiter;
  // Reserving rather than peeking bounds scrypt runs exactly, even when concurrent misses await a
  // slow store.
  if (limiter && !limiter.check(clientLimitKey(req))) {
    throw new HttpError(429, 'too many key checks from this address', limiter.retryAfterSec);
  }
}

async function resolveBearer(
  req: IncomingMessage,
  token: string,
  opts: AuthOptions,
): Promise<BearerIdentity> {
  if (opts.localKey.matches(token)) {
    return {
      tenantId: envTenant(),
      subject: LOCAL_KEY_SUBJECT,
      role: 'member',
      scopes: [],
      localKey: true,
    };
  }
  if (opts.authResolver && !token.startsWith(API_KEY_PREFIX)) {
    const deadlineMs = deadlineMsOr(opts.authResolverTimeoutMs, DEFAULT_RESOLVER_DEADLINE_MS);
    let clean: ResolvedBearer;
    try {
      clean = await askResolver(opts.authResolver, token, deadlineMs);
    } catch (err) {
      if (err instanceof HttpError && err.status === 401) chargeScryptRun(req, opts);
      throw err;
    }
    return { ...clean, viaAuthResolver: true, owner: clean.subject };
  }
  return resolveApiKey(req, token, opts);
}

async function keyRights(
  key: VerifiedApiKey,
  opts: AuthOptions,
): Promise<Pick<ResolvedBearer, 'scopes' | 'reviewScopes'>> {
  if (opts.keyGrants === undefined || key.role !== 'member' || !key.ownerSubject) {
    return { scopes: key.scopes };
  }
  const answer = await askKeyGrants(
    opts.keyGrants,
    { tenantId: key.tenantId, keyId: key.keyId, owner: key.ownerSubject },
    opts.keyGrantsTimeoutMs,
  );
  const more = withoutHookAudience(answer.scopes);
  const scopes = more.length === 0 ? key.scopes : [...new Set([...key.scopes, ...more])];
  const { reviewScopes } = answer;
  return reviewScopes === undefined ? { scopes } : { scopes, reviewScopes };
}

async function resolveApiKey(
  req: IncomingMessage,
  token: string,
  opts: AuthOptions,
): Promise<BearerIdentity> {
  const address = clientLimitKey(req);
  const key = await opts.keyVerifier.verify(
    token,
    opts.store,
    opts.keyVerifier.boundFor(address, () => chargeScryptRun(req, opts)),
    () => chargeScryptRun(req, opts),
  );
  if (!key) throw new HttpError(401, 'invalid api key');
  if (key.maker) await opts.keyMakerCheck?.({ tenantId: key.tenantId, maker: key.maker });
  const id: BearerIdentity = {
    tenantId: key.tenantId,
    subject: `api_key:${key.keyId}`,
    role: key.role,
    ...(await keyRights(key, opts)),
  };
  if (key.ownerSubject) id.owner = key.ownerSubject;
  return id;
}

async function checkAuth(
  req: IncomingMessage,
  opts: AuthOptions,
  audience: KeyAudience = 'api',
): Promise<BearerIdentity> {
  const auth = readAuthHeader(req);
  if (auth.kind === 'malformed') {
    throw new HttpError(401, 'invalid api key');
  }
  if (auth.kind === 'bearer') {
    const id = await resolveBearer(req, auth.token, opts);
    assertKeyAudience(id, audience);
    return id;
  }
  // Only this machine's own user is told where the key is; a proxied caller or a page learns
  // nothing.
  throw new HttpError(401, isLocalCaller(req) ? KEY_REQUIRED_MESSAGE : 'auth required');
}

function bearerActor(id: BearerIdentity): Actor {
  const actor: Actor = { subject: id.subject, role: id.role, scopes: id.scopes };
  if (id.owner !== undefined) actor.owner = id.owner;
  if (id.reviewScopes !== undefined) actor.reviewScopes = id.reviewScopes;
  if (id.localKey) actor.localKey = true;
  if (id.viaAuthResolver) actor.viaAuthResolver = true;
  // Only the server's own tenant owns the host; any other tenant's admin key is a tenant admin.
  else if (id.role === 'admin' && id.tenantId === envTenant()) actor.hostAdmin = true;
  return actor;
}

const CALLER_WARN_EVERY_MS = MINUTE_MS;
const callerWarnedAt = new Map<string, number>();

function warnCallerLimited({
  key,
  tenantId,
  person,
}: {
  key: string;
  tenantId: string;
  person: string;
}): void {
  const now = Date.now();
  const last = callerWarnedAt.get(key);
  if (last !== undefined && now - last < CALLER_WARN_EVERY_MS) return;
  callerWarnedAt.delete(key);
  if (callerWarnedAt.size >= LIMITER_MAX_KEYS) {
    const oldest = callerWarnedAt.keys().next();
    if (!oldest.done) callerWarnedAt.delete(oldest.value);
  }
  callerWarnedAt.set(key, now);
  log.warn('caller over its rate limit; its further 429s this minute are not logged', {
    tenant: tenantId,
    person,
  });
}

function chargeCaller(
  req: IncomingMessage,
  tenantId: string,
  actor: Actor,
  opts: AuthOptions,
): void {
  const limiter = opts.callerLimiter;
  if (limiter) {
    const person = ownerOrSubject(actor);
    const key = `${tenantId}\u0000${person}`;
    if (!limiter.check(key)) {
      warnCallerLimited({ key, tenantId, person });
      throw new HttpError(429, 'rate limit exceeded for this caller', limiter.retryAfterSec);
    }
  }
  // After the charge, so a request the per-caller bucket refused never spends the key's quota.
  askKeyQuota(req, tenantId, actor, opts.keyQuota);
}

// The order of a scope list grants nothing, and a resolver may change it from call to call.
const inOneOrder = (id: BearerIdentity): BearerIdentity => ({
  ...id,
  scopes: id.scopes && [...id.scopes].sort(),
  reviewScopes: id.reviewScopes && [...id.reviewScopes].sort(),
});

/** Builds a per-request Context from the Authorization header and remote address; throws
 * HttpError(401) on bad ones. Reads the store only for an API-key-shaped Bearer (or any Bearer
 * with no resolver), so the local key stays cheap. */
export async function buildContextWithAuth(
  req: IncomingMessage,
  opts: ContextOptions,
  audience?: KeyAudience,
): Promise<Context> {
  const id = await checkAuth(req, opts, audience);
  noteAdmission(req, async () =>
    isDeepStrictEqual(inOneOrder(await checkAuth(req, opts, audience)), inOneOrder(id)),
  );
  const ctx = contextFor(id, opts, req, audience);
  noteAccess(req, { role: ctx.actor.role });
  chargeCaller(req, id.tenantId, ctx.actor, opts);
  return ctx;
}

/** The auth check again, uncharged, for a handler that authenticated with requireAuth before a
 * slow body read and must re-check right before it acts. */
export async function recheckContextWithAuth(
  req: IncomingMessage,
  opts: ContextOptions,
): Promise<Context> {
  return contextFor(await checkAuth(req, opts), opts, req);
}

function contextFor(
  id: BearerIdentity,
  opts: ContextOptions,
  req: IncomingMessage,
  audience: KeyAudience = 'api',
): Context {
  // A store other than hippo.db is a team's central server, so its folder's config.json must not
  // decide shared-ness.
  const team = !opts.onHippoDb;
  // The reader keys on the file's stamp, so each request still sees an edit made while the server
  // runs.
  const config = opts.configAt(opts.hippoRoot);
  const { ledgerStore } = opts;
  const ledger = ledgerStore && {
    ledger: ledgerStore.ledger,
    folderFiles: ledgerStore.folderFiles,
    config,
  };
  // Per request, never cached at serve: the global store can be created while the server runs.
  const infra = opts.infra();
  const callers = opts.callers;
  const actor = bearerActor(id);
  const { store, signal, detached, projectWriteGate, projectWriteGateTimeoutMs } = opts;
  const reach =
    audience === 'prompt-hook'
      ? undefined
      : contextReach(opts.reachOf(team), opts.configAt, infra.embedderFor, ledger);
  return {
    tenantId: id.tenantId,
    actor,
    store,
    ...(reach && { reach }),
    config,
    callers,
    clientKey: requestClientKey(req),
    ...clientNamesOf(req),
    infra,
    signal,
    detached,
    projectWriteGate,
    projectWriteGateTimeoutMs,
  };
}

/** Auth check for routes that need no tenant Context (e.g. the MCP transport, which resolves its
 * own root): throws HttpError 401 like buildContextWithAuth. */
export async function requireAuth(req: IncomingMessage, opts: AuthOptions): Promise<void> {
  const id = await checkAuth(req, opts);
  chargeCaller(req, id.tenantId, bearerActor(id), opts);
}

/** Never rejects or charges a caller bucket: an outage (5xx) or a throttle (429) skips one tick;
 * only a definite 4xx denial closes the stream. */
export async function heartbeatVerdict(
  req: IncomingMessage,
  opts: AuthOptions,
): Promise<'ok' | 'revoked' | 'unavailable'> {
  try {
    await checkAuth(req, opts);
    return 'ok';
  } catch (err) {
    if (!(err instanceof HttpError)) {
      log.error(`heartbeat auth check failed: ${errorMessage(err)}`, errorFields(err));
    }
    return err instanceof HttpError && err.status < 500 && err.status !== 429
      ? 'revoked'
      : 'unavailable';
  }
}

/** Gate for any action beyond the caller's own tenant: a tenant's admin, by key or resolver, is
 * never a host admin. */
export function assertCrossTenantAdmin(ctx: Context, what: string): void {
  if (ctx.actor.role !== 'admin') throw new HttpError(403, `${what} requires admin role`);
  if (!ctx.actor.hostAdmin) throw new HttpError(403, `${what} requires a host admin`);
}
