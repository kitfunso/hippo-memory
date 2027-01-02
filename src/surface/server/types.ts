import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Actor, Context, EntryContext, SleepOptions, SleepResult } from '../../api/index.js';
import type { ContextWith, ProjectWriteGate } from '../../api/types.js';
import type { JsonValue } from '../../base/util/json.js';
import type { Role, RoleLevel } from '../../base/scope/role.js';
import type { RateLimiter } from './rate-limit.js';
import type { RouteLookup } from './route-lookup.js';
import type { BoundAddonRoute } from './route-table.js';
import type { HippoStore, OptionalGroup, StoreGroup } from '../../base/ports/store-index.js';
import type { RequiredStore, StoreReach, StoreWith } from '../../base/ports/store.js';
import type { McpTools } from '../mcp/protocol.js';
import type { OnSourceAccessChange } from '../connectors/source-access.js';
import type { LocalKey } from './local-key.js';
import type { KeyVerifier } from './api-key.js';
import type { KeyMakerCheck } from './key-maker.js';
import type { ConfigReader } from '../../host/config-file.js';
import type { CallerState } from '../../api/callers.js';
import type { SleepQueue } from './sleep-offload.js';
import type { InfraPorts } from '../../base/ports/infra.js';
import type { DetachedWork } from '../../domain/search/detached-work.js';
import type { ConnectorStore } from '../connectors/ingest.js';
import type { PromptHookHost } from './prompt-hook-host.js';

export interface ServerHandle {
  port: number;
  url: string;
  stop: () => Promise<void>;
  /** Introspection-only: the underlying node:http Server, so tests can assert keep-alive/headers
   * timeout hardening without reaching into serve()'s closure. Do not use for control flow. */
  server?: import('node:http').Server;
}

/** Identity an {@link AuthResolver} vouches for. The core sanitises it before use. Map an IdP groups
 * claim with `roleFromGroups`; on `refused`, return null, log the reason and never log the claim. */
export interface ResolvedBearer {
  tenantId: string;
  subject: string;
  /** 'admin', 'member' or 'viewer'; any other value, or none, reads as 'viewer'. Admin is
   * tenant-only, yet can mint member API keys (POST /v1/auth/keys). They end with the minter only
   * when `serve()` has a {@link KeyMakerActive}; else revoke them with the exported authRevoke. */
  role: Role;
  scopes?: readonly string[];
  /** Restricted scopes whose held rows a member may decide. Unused for admin actors. */
  reviewScopes?: readonly string[];
}

/** serve()'s OAuth setting: hippo is the protected resource, never the authorization server.
 * Rules: https unless loopback, path ends in /mcp, no query, fragment or encoded slash, no
 * offline_access scope; each issuer exactly as its server publishes it, printable ASCII, normal
 * URL form. */
export interface OAuthResource {
  /** The public URL clients use for /mcp, in normal URL form: https, or http on a loopback host. */
  readonly resource: string;
  /** Issuers the authResolver accepts, at least one; each as its server publishes it: printable
   * ASCII, normal URL form. */
  readonly authorizationServers: readonly string[];
  /** Scopes a client asks for, sent as scopes_supported and in the challenge's scope. */
  readonly scopes?: readonly string[];
}

/** The two `WWW-Authenticate` values a /mcp 401 can carry, built once at boot. */
export interface OAuthChallenge {
  readonly withError: string;
  readonly withoutError: string;
}

/** Sole judge of non-`hk_` bearer tokens: null is 401, throw/deadline is 503 (throw only when upstream is down).
 * Return null if `roleFromGroups` refuses (log reason, never claim); with `oauth`, verify signature, issuer
 * (in `oauth.authorizationServers`), audience (includes `oauth.resource`) and expiry, as core checks none. */
export type AuthResolver = (
  token: string,
  /** Aborted when the deadline passes, so a slow upstream call can stop. */
  signal?: AbortSignal,
) => ResolvedBearer | null | Promise<ResolvedBearer | null>;

/** What an add-on route's handler gets: the caller core authenticated and the parsed JSON body. */
export interface AddonCall {
  readonly ctx: EntryContext;
  readonly body: Readonly<Record<string, JsonValue>>;
}

/** A POST /v1 route an add-on mounts through serve(): core authenticates and parses first, then
 * sends the returned value as 200 JSON. Unset, `storeReady` means the route runs on hippo.db
 * alone. */
export interface AddonRoute {
  readonly path: string;
  readonly handler: (call: AddonCall) => Promise<JsonValue>;
  readonly storeReady?: StoreGroup;
  /** The least role let in; unset means 'editor'. Set 'viewer' only on a route that writes nothing,
   * since the exported write helpers trust this level. */
  readonly level?: RoleLevel;
}

export interface RateLimitSpec {
  ratePerSec: number;
  burst: number;
}

/** What {@link KeyQuota} is asked about one request. */
export interface KeyQuotaCall {
  readonly tenantId: string;
  readonly actor: Readonly<Actor>;
  readonly method: string;
  /** The URL path without its query. */
  readonly path: string;
  readonly requestId: string | undefined;
}

/** A 429 with `Retry-After`: a finite retryAfterSec above 0 (rounded up, at most 86400) and a non-empty message. */
export interface KeyQuotaRefusal {
  readonly retryAfterSec: number;
  readonly message: string;
}

/** Never asked for the local CLI key. A throw or a malformed answer admits it; a promise answer is off-contract. */
export type KeyQuota = (call: KeyQuotaCall) => KeyQuotaRefusal | null;

/** What {@link KeyGrants} is asked about one request. */
export interface KeyGrantsCall {
  readonly tenantId: string;
  readonly keyId: string;
  readonly owner: string;
}

/** `scopes` join the key's read grants; `reviewScopes` are the ones whose held rows it may decide. */
export interface KeyGrantsAnswer {
  readonly scopes: readonly string[];
  readonly reviewScopes?: readonly string[];
}

export type KeyGrantsReply = readonly string[] | KeyGrantsAnswer;

/**
 * Restricted scopes to add to an owned member API key, asked on every request and every stream
 * heartbeat, and again when a request body took over 1 s to arrive; the answer is a list of scopes
 * or an object with two lists, joins the key's stored grants and is never kept. Never asked for an
 * admin key, a key with no owner, the local key, or a caller an authResolver answered. A throw, a
 * rejection, a miss of the deadline, an answer of neither shape, or a list with more than 1024
 * entries, an entry that is not a string or an entry over 256 characters is a 503, `key grants
 * unavailable`, since a silent miss would hide rows a caller may read. Keep it cache-backed.
 */
export type KeyGrants = (
  call: KeyGrantsCall,
  signal: AbortSignal,
) => KeyGrantsReply | Promise<KeyGrantsReply>;

/** What {@link KeyMakerActive} is asked about: the signed-in person who made an API key. */
export interface KeyMakerCall {
  readonly tenantId: string;
  /** The `subject` your authResolver gave for the person when they made the key. */
  readonly maker: string;
}

/**
 * Tells if the person is still in the company login: true lets their keys in, false is a 401 that
 * says why. Asked at the first use of a key a signed-in person made, then at most once a minute for
 * each person and tenant, so a removal works within 60 seconds. Core keeps the answer for that
 * minute: do not answer from a cache of your own, which would add its age to the 60 seconds. A throw, a
 * rejection, a miss of the deadline or any other answer is a 503, `company login unavailable`, and
 * is kept for the minute too, so retry a short fault inside this function. Never asked for a key no
 * signed-in person made, the local key, or a caller an authResolver answered.
 */
export type KeyMakerActive = (
  call: KeyMakerCall,
  signal: AbortSignal,
) => boolean | Promise<boolean>;

export interface ServeOptions {
  hippoRoot: string;
  /** Runs on every request and SSE heartbeat, and again when a request body took over 1 s to arrive,
   * so keep it cache-backed; API keys never reach it. */
  authResolver?: AuthResolver;
  /** Deadline for one authResolver or keyMakerActive call; defaults to 5000 ms. */
  authResolverTimeoutMs?: number;
  /** Ends the API keys a signed-in person made when that person leaves; see {@link KeyMakerActive}.
   * Unset, such a key works until it expires or somebody revokes it. */
  keyMakerActive?: KeyMakerActive;
  /** OAuth metadata for /mcp, named in a POST /mcp 401 only; boot refuses it without an authResolver. */
  oauth?: OAuthResource;
  port?: number;
  host?: string;
  /** Stop and exit on SIGINT/SIGTERM, and drain then exit 1 on an uncaught exception or
   * unhandled rejection. A stop still running 10 s past `shutdownDrainMs` ends the process with
   * a failure exit. Only `hippo serve` sets this. */
  handleSignals?: boolean;
  /** How long stop() lets in-flight requests finish before closing their sockets; defaults to
   * 5000 ms. */
  shutdownDrainMs?: number;
  /** How long a request may stay unanswered before one warn names it; the request itself is left
   * alone. Defaults to 60000 ms. */
  slowRequestWarnMs?: number;
  /** Defaults to hippo.db under `hippoRoot`. A store of another kind runs only the routes ported
   * to it; its caller closes it. */
  store?: HippoStore;
  autoSleep?: false;
  /** How POST /v1/sleep runs on a store that is not hippo.db with its `consolidation` group: run it in
   * another process and resolve once that process has ended. One runs at a time, and stop() waits for
   * it. Core sets no deadline on it, so the promise must settle by the host's own deadline. Unset, the route
   * answers 501 there. */
  sleep?: (ctx: Context, opts: SleepOptions) => Promise<SleepResult>;
  routes?: readonly AddonRoute[];
  mintBodyDeadlineMs?: number;
  /** Tests only: shortens the wait for a signed webhook's body, which defaults to 10 s. */
  webhookBodyDeadlineMs?: number;
  /** PEM certificate and key: serve() then answers HTTPS only. Unset means cleartext
   * HTTP, which needs a TLS-terminating proxy in front on any non-loopback bind. */
  tls?: { cert: string | Buffer; key: string | Buffer };
  /** Lets a non-loopback bind start without `tls`, for TLS that ends at a proxy in front; else
   * serve() refuses it. Also HIPPO_ALLOW_CLEARTEXT=1. */
  allowCleartext?: boolean;
  /** Static JSON served to anyone at GET <path>; built once at boot and never authenticated, so
   * it must hold nothing secret. */
  publicJson?: Readonly<Record<string, JsonValue>>;
  /** Request limits: perCaller after auth, on by default (HIPPO_CALLER_RPS, else 20 per second,
   * burst 40); perAddress replaces HIPPO_V1_RPS when set; 'off' disables either;
   * failedAuthPerAddress guards scrypt. */
  rateLimits?: {
    perCaller?: RateLimitSpec | 'off';
    perAddress?: RateLimitSpec | 'off';
    failedAuthPerAddress?: RateLimitSpec;
  };
  /**
   * Asked before a write under a caller's project, with the project's `aliases` (empty for a write
   * to a saved row): null lets it run, a string refuses it as 403 with that text, and `{ scope }`
   * lets it run and puts an open note in that restricted scope. A scope answer admits a write to a
   * saved row. Statuses: 400 for a bad project name (the gate is not asked), 403 for a refusal,
   * 500 for any other throw or rejection (the gate's text stays in the server log) and for a scope
   * that no team can hold,
   * 503 for a busy store or past the deadline. The local CLI key (subject localhost:cli, no owner)
   * reaches the gate too, so a gate that should let it through must allow it. A promote on a shared
   * store asks with the row's stored origin, never the project in the request body. Add-on routes that
   * call the exported captureSessionTexts, preCompactForCaller, saveCompactionItemsForCaller,
   * captureFailureForCaller or sessionEndHandoffForCaller still call admitProjectWrite first,
   * before any work for the body. On a shared store that can answer, those five ask the gate again
   * for the scope of their own note.
   */
  projectWriteGate?: ProjectWriteGate;
  /** Deadline for one projectWriteGate call; defaults to 5000 ms. */
  projectWriteGateTimeoutMs?: number;
  /** Asked once per request after the per-caller charge; a throw or a malformed answer admits it: quota guards load. */
  keyQuota?: KeyQuota;
  /** Adds restricted scopes to an owned member API key on each request; see {@link KeyGrants}. */
  keyGrants?: KeyGrants;
  /** Called after a signed Slack or GitHub delivery about who can read a channel or a repository.
   * It is a hint to read the list again: the payload is not passed on and is not proof. A delivery
   * can be lost, so also read the list on a schedule. Unset, such a delivery is parked as an
   * unhandled event, as before. */
  onSourceAccessChange?: OnSourceAccessChange;
  /** Deadline for one keyGrants call; defaults to 5000 ms. */
  keyGrantsTimeoutMs?: number;
}

/** Counts this server's /health reports, since it started. */
export interface ServerCounts {
  /** Requests answered 504 by the handler deadline. */
  handlerDeadlines: number;
  /** Background sleeps its writes started. */
  autoSleeps: number;
}

export type ResolvedServeOptions = ServeOptions & {
  store: HippoStore;
  /** The store is hippo.db rather than a caller's own: its folder's config.json decides
   * shared-ness, and an add-on route naming no group runs on it alone. */
  onHippoDb: boolean;
  /** What a request's store call reaches, probed per request (`shared` is the transport's flag). */
  reachOf: (shared: boolean) => StoreReach;
  /** A store the server built at boot, as this request calls it: each call to a worker waits on
   * its deadline. */
  storeFor: <S extends HippoStore>(store: S) => S;
  /** Fires when this request passes its deadline; unset outside a request and for an exempt
   * route. */
  signal?: AbortSignal;
  /** This server's own config reader: each request reads config.json through it. */
  configAt: ConfigReader;
  publicJsonBodies: ReadonlyMap<string, string>;
  /** The /mcp 401 challenge, frozen at boot from the checked oauth setting. */
  readonly oauthChallenge?: OAuthChallenge;
  /** The /v1 rows for this store, each row's store need settled at boot. */
  v1Routes: RouteLookup<BoundRoute>;
  /** The MCP tools this store serves, each tool's store need settled at boot. */
  mcpTools: McpTools<RequiredStore>;
  /** The add-on routes by path, each with its store need settled at boot. */
  addonRoutes: ReadonlyMap<string, BoundAddonRoute>;
  callerLimiter?: RateLimiter;
  failedAuthLimiter: RateLimiter;
  /** The local key this server issued at boot, which the CLI and hooks on its machine send. */
  localKey: LocalKey;
  /** This server's key checks: the tokens it proved and the derivations it runs. */
  keyVerifier: KeyVerifier;
  /** The `keyMakerActive` check with the answers this server keeps; unset without the option. */
  keyMakerCheck?: KeyMakerCheck;
  /** This server's per-caller state, handed to every request's Context. */
  callers: CallerState;
  /** `callers` as one request reads them: the auto-sleep count runs on the request's own store,
   * which `storeFor` maps. */
  callersFor: (storeFor: <S extends HippoStore>(store: S) => S) => CallerState;
  /** The served store as a ledger home, proved at boot; unset for a store that keeps no ledger. */
  ledgerStore?: StoreWith<'ledger' | 'folderFiles'>;
  /** This server's outside services: one reranker registry for the server's life, the rest per
   * Context. */
  infra: () => InfraPorts;
  /** Keeps the work a request starts and does not wait on; the server's stop settles it. */
  detached: DetachedWork;
  sleeps: SleepQueue;
  counts: ServerCounts;
  promptHook: PromptHookHost;
};

/** Per-request values the /v1 route handlers read. */
export interface RouteRequest {
  req: IncomingMessage;
  res: ServerResponse;
  opts: ResolvedServeOptions;
  query: URLSearchParams;
}

/** A request past the dispatch gate, carrying the caller the gate authenticated. */
export interface AuthedRouteRequest extends RouteRequest {
  ctx: Context;
}

/** A request past the gate whose store boot proved holds the optional groups `G`. */
export type GroupRequest<G extends OptionalGroup> = AuthedRouteRequest & { ctx: ContextWith<G> };

/** A connector webhook's request, with the connector store boot proved; the handler checks the
 * sender itself. */
export interface WebhookRouteRequest extends RouteRequest {
  readonly store: ConnectorStore;
}

export type RouteAuth =
  | 'viewer'
  | 'editor'
  | 'admin'
  | 'reviewer'
  | 'host-admin-local'
  | 'prompt-hook-key'
  | 'webhook-signature'
  | 'dashboard-session';

/** The gates a /v1 row's caller passes before its handler runs. */
type GatedAuth = Exclude<RouteAuth, 'webhook-signature' | 'dashboard-session'>;

/** A pattern row's params by name; a `:name(int)` value holds digits only. */
export type RouteParams = Readonly<Record<string, string>>;

/** An exact path, or a pattern whose `:name` segments arrive as params, each paired with one
 * method's handler. */
export type PathEndpoint<R> =
  | { path: string; handler: (r: R) => Promise<void> }
  | { pattern: string; handler: (r: R, params: RouteParams) => Promise<void> };

/** The dashboard's app pages also take any path outside its JSON API, which an expression says
 * and a pattern cannot. */
export type RouteEndpoint<R> =
  | PathEndpoint<R>
  | { regex: RegExp; handler: (r: R, match: RegExpMatchArray) => Promise<void> };

/** A route as the gate runs it, its store need already settled at boot. */
export type BoundRoute = { method: string; unported?: true } & (
  | ({ auth: GatedAuth } & PathEndpoint<AuthedRouteRequest>)
  | ({ auth: 'webhook-signature' } & PathEndpoint<RouteRequest>)
);

type AnyStoreRoute = {
  method: string;
  auth: GatedAuth;
  storeReady?: never;
} & ({ hippoDbOnly?: string; runsSleep?: never } | { hippoDbOnly?: never; runsSleep: true }) &
  PathEndpoint<AuthedRouteRequest>;

export type GroupRouteOf<G extends OptionalGroup> = {
  method: string;
  auth: GatedAuth;
  storeReady: G;
  hippoDbOnly?: never;
  runsSleep?: never;
} & PathEndpoint<GroupRequest<G>>;

/** A route that needs any one optional group. */
export type GroupRoute = { [G in OptionalGroup]: GroupRouteOf<G> }[OptionalGroup];

export type WebhookRoute = {
  method: string;
  auth: 'webhook-signature';
  storeReady?: never;
  hippoDbOnly?: never;
  runsSleep?: never;
} & PathEndpoint<WebhookRouteRequest>;

/** One /v1 route: an exact path or a matchPath pattern, paired with one method's handler. Under
 * another store it runs only with its `storeReady` group; its hippo.db work runs on a worker
 * thread when the store has one. */
export type Route = AnyStoreRoute | GroupRoute | WebhookRoute;
