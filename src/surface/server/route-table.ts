import { contextReach, type Context } from '../../api/index.js';
import { handleGitHubEventsWebhook } from '../connectors/github/webhook.js';
import { handleSlackEventsWebhook } from '../connectors/slack/webhook.js';
import { CONNECTOR_GROUPS, type WebhookPorts } from '../connectors/ingest.js';
import {
  hasGroup,
  hasGroups,
  type HippoStore,
  type OptionalGroup,
  type StoreWith,
} from '../../base/ports/store.js';
import { HttpError, STORE_NOT_PORTED_MESSAGE } from '../../base/errors/http-errors.js';
import {
  closeIfBodyUnread,
  JSON_HEADERS,
  sendJson,
  type WebhookRequest,
} from '../http/http-util.js';
import { assertCrossTenantAdmin, buildContextWithAuth, isLocalCaller } from './auth.js';
import { INT_PARAM, matchPath, noteAccess } from './request.js';
import { mayReview } from '../../base/scope/recall-scope.js';
import { canWrite, VIEWER_REFUSAL, type RoleLevel } from '../../base/scope/role.js';
import { routeLookup, type RouteLookup } from './route-lookup.js';
import {
  handleApproveQuarantine,
  handleCreateAuthKey,
  handleEditQuarantine,
  handleGrantAuthKeyScope,
  handleListAudit,
  handleListAuthKeys,
  handleListQuarantine,
  handleMergeQuarantine,
  handleRejectQuarantine,
  handleRevokeAuthKey,
  handleUngrantAuthKeyScope,
} from './routes/admin.js';
import {
  handleApplyOutcome,
  handleArchiveMemory,
  handleCreateMemory,
  handleForgetMemory,
  handleGetGraph,
  handlePromoteMemory,
  handleRunSleep,
  handleSupersedeMemory,
} from './routes/memories.js';
import { kindRows } from './routes/kind-routes.js';
import { objectRoutes, versionedRoutes } from './routes/object-routes.js';
import { CUSTOMER_NOTE_ROUTES } from './routes/customer-notes.js';
import { DECISION_ROUTES } from './routes/decisions.js';
import { INCIDENT_ROUTES } from './routes/incidents.js';
import { POLICY_ROUTES } from './routes/policies.js';
import { PREDICTION_ROUTES } from './routes/predictions.js';
import { PROCESS_ROUTES } from './routes/processes.js';
import { PROJECT_BRIEF_ROUTES } from './routes/project-briefs.js';
import { SKILL_ROUTES } from './routes/skills.js';
import {
  handleAssembleSession,
  handleDrillRecall,
  handleGetContext,
  handleOpenMemory,
  handleRecallMemories,
} from './routes/recall.js';
import { handleNearestVectors, handleQueryVector } from './routes/vectors.js';
import { handleContextPrompt, promptHookCaller } from './routes/context-prompt.js';
import { parseJsonBody } from './validation.js';
import type {
  AddonRoute,
  AuthedRouteRequest,
  BoundRoute,
  GroupRequest,
  GroupRouteOf,
  PathEndpoint,
  Route,
  RouteEndpoint,
  RouteRequest,
  WebhookRoute,
  WebhookRouteRequest,
} from './types.js';

function webhook(
  handle: (r: WebhookRequest, ports: WebhookPorts) => Promise<void>,
): (r: WebhookRouteRequest) => Promise<void> {
  return async ({ req, res, opts, store }) => {
    const infra = opts.infra();
    const reach = contextReach(opts.reachOf(false), opts.configAt, infra.embedderFor);
    await handle(
      { req, res, opts },
      { store, config: opts.configAt(opts.hippoRoot), infra, reach },
    );
  };
}

export const V1_ROUTES: readonly Route[] = [
  {
    method: 'POST',
    path: '/v1/memories',
    auth: 'editor',
    handler: handleCreateMemory,
  },
  {
    method: 'GET',
    path: '/v1/graph',
    auth: 'viewer',
    storeReady: 'graphReads',
    handler: handleGetGraph,
  },
  {
    method: 'GET',
    path: '/v1/memories',
    auth: 'viewer',
    handler: handleRecallMemories,
  },
  {
    method: 'GET',
    pattern: '/v1/memories/:id',
    auth: 'viewer',
    handler: handleOpenMemory,
  },
  {
    method: 'GET',
    pattern: '/v1/sessions/:id/assemble',
    auth: 'viewer',
    storeReady: 'dagReads',
    handler: handleAssembleSession,
  },
  {
    method: 'GET',
    pattern: '/v1/recall/drill/:id',
    auth: 'viewer',
    storeReady: 'dagReads',
    handler: handleDrillRecall,
  },
  {
    method: 'POST',
    pattern: '/v1/memories/:id/archive',
    auth: 'editor',
    handler: handleArchiveMemory,
  },
  {
    method: 'POST',
    pattern: '/v1/memories/:id/supersede',
    auth: 'editor',
    handler: handleSupersedeMemory,
  },
  {
    method: 'POST',
    pattern: '/v1/memories/:id/promote',
    auth: 'editor',
    handler: handlePromoteMemory,
  },
  {
    method: 'DELETE',
    pattern: '/v1/memories/:id',
    auth: 'editor',
    handler: handleForgetMemory,
  },
  {
    method: 'POST',
    path: '/v1/outcome',
    auth: 'editor',
    handler: handleApplyOutcome,
  },
  {
    method: 'GET',
    path: '/v1/context',
    auth: 'viewer',
    handler: handleGetContext,
  },
  {
    method: 'POST',
    path: '/v1/context/prompt',
    auth: 'prompt-hook-key',
    hippoDbOnly: 'reads each store folder through read-only workers',
    handler: handleContextPrompt,
  },
  {
    method: 'POST',
    path: '/v1/vectors/nearest',
    auth: 'viewer',
    storeReady: 'vectors',
    handler: handleNearestVectors,
  },
  {
    method: 'POST',
    path: '/v1/vectors/query',
    auth: 'viewer',
    handler: handleQueryVector,
  },
  {
    method: 'POST',
    path: '/v1/sleep',
    auth: 'host-admin-local',
    runsSleep: true,
    handler: handleRunSleep,
  },
  {
    method: 'POST',
    path: '/v1/auth/keys',
    auth: 'admin',
    handler: handleCreateAuthKey,
  },
  {
    method: 'GET',
    path: '/v1/auth/keys',
    auth: 'viewer',
    handler: handleListAuthKeys,
  },
  {
    method: 'DELETE',
    pattern: '/v1/auth/keys/:keyId',
    auth: 'viewer',
    handler: handleRevokeAuthKey,
  },
  {
    method: 'POST',
    pattern: '/v1/auth/keys/:keyId/grants',
    auth: 'admin',
    handler: handleGrantAuthKeyScope,
  },
  {
    method: 'DELETE',
    pattern: '/v1/auth/keys/:keyId/grants',
    auth: 'admin',
    handler: handleUngrantAuthKeyScope,
  },
  {
    method: 'GET',
    path: '/v1/quarantine',
    auth: 'reviewer',
    storeReady: 'quarantine',
    handler: handleListQuarantine,
  },
  {
    method: 'POST',
    pattern: '/v1/quarantine/:id/approve',
    auth: 'reviewer',
    storeReady: 'quarantine',
    handler: handleApproveQuarantine,
  },
  {
    method: 'POST',
    pattern: '/v1/quarantine/:id/reject',
    auth: 'reviewer',
    storeReady: 'quarantine',
    handler: handleRejectQuarantine,
  },
  {
    method: 'POST',
    pattern: '/v1/quarantine/:id/edit',
    auth: 'reviewer',
    storeReady: 'quarantine',
    handler: handleEditQuarantine,
  },
  {
    method: 'POST',
    pattern: '/v1/quarantine/:id/merge',
    auth: 'admin',
    storeReady: 'quarantine',
    handler: handleMergeQuarantine,
  },
  {
    method: 'GET',
    path: '/v1/audit',
    auth: 'viewer',
    handler: handleListAudit,
  },
  ...kindRows(PREDICTION_ROUTES),
  ...objectRoutes(DECISION_ROUTES),
  ...objectRoutes(INCIDENT_ROUTES),
  ...versionedRoutes(PROCESS_ROUTES),
  ...versionedRoutes(POLICY_ROUTES),
  ...versionedRoutes(SKILL_ROUTES),
  ...versionedRoutes(PROJECT_BRIEF_ROUTES),
  ...versionedRoutes(CUSTOMER_NOTE_ROUTES),
  {
    method: 'POST',
    path: '/v1/connectors/slack/events',
    auth: 'webhook-signature',
    handler: webhook(handleSlackEventsWebhook),
  },
  {
    method: 'POST',
    path: '/v1/connectors/github/events',
    auth: 'webhook-signature',
    handler: webhook(handleGitHubEventsWebhook),
  },
];

/** The handler bound to this path's params, or null when the path differs. */
export function bindPath<R>(
  route: RouteEndpoint<R>,
  path: string,
): ((r: R) => Promise<void>) | null {
  if ('path' in route) return path === route.path ? route.handler : null;
  if ('pattern' in route) {
    const params = matchPath(route.pattern, path);
    return params ? (r) => route.handler(r, params) : null;
  }
  const match = path.match(route.regex);
  return match ? (r) => route.handler(r, match) : null;
}

/** Whether a row serves this method and path, whatever its store; a malformed `%` escape throws
 * as in routeMatches. */
export function routeServes(route: Route, method: string, path: string): boolean {
  return bindPath<never>(route, path) !== null && method === route.method;
}

/** The route's run for this request, gate first, or null when method or path differ. The matcher
 * runs before the method check, as the inline route blocks did, so a malformed `%` escape still
 * throws from matchPath on any method. */
function routeMatches(
  route: BoundRoute,
  method: string,
  path: string,
): ((r: RouteRequest) => Promise<void>) | null {
  if (route.auth === 'webhook-signature') {
    const run = bindPath<RouteRequest>(route, path);
    return run === null || method !== route.method ? null : run;
  }
  const run = bindPath<AuthedRouteRequest>(route, path);
  if (run === null || method !== route.method) return null;
  return async (r) => run({ ...r, ctx: await passAuthGate(route, r) });
}

async function passAuthGate(
  route: Exclude<BoundRoute, { auth: 'webhook-signature' }>,
  { req, opts }: RouteRequest,
): Promise<Context> {
  const label = routeLabel(route);
  if (route.auth === 'prompt-hook-key') {
    const caller = await promptHookCaller(req, opts, label);
    if (route.unported) await notPorted();
    return caller;
  }
  // Defence in depth, not the boundary: a proxy or a browser page on this host connects from
  // loopback too.
  if (route.auth === 'host-admin-local' && !isLocalCaller(req)) {
    throw new HttpError(
      403,
      `${label} is loopback-only (host-wide consolidation; see CHANGELOG v1.11.4)`,
    );
  }
  const ctx = await buildContextWithAuth(req, opts);
  if (route.unported) await notPorted();
  if (route.auth === 'editor' || route.auth === 'admin') assertLevel(route.auth, ctx, label);
  if (route.auth === 'reviewer' && !mayReview(ctx.actor)) {
    throw new HttpError(403, `${label} requires admin role`);
  }
  if (route.auth === 'host-admin-local') assertCrossTenantAdmin(ctx, label);
  return ctx;
}

/** Refuses a caller below the route's level: an admin row needs admin, an editor row needs a role
 * that can write. */
function assertLevel(level: RoleLevel, ctx: Context, label: string): void {
  if (level === 'admin' && ctx.actor.role !== 'admin') {
    throw new HttpError(403, `${label} requires admin role`);
  }
  if (level === 'editor' && !canWrite(ctx.actor.role)) throw new HttpError(403, VIEWER_REFUSAL);
}

/** The route as the access line names it: params by name without their type, so no line carries
 * a caller's id. */
export function routeLabel(route: RouteEndpoint<never>): string {
  if ('path' in route) return route.path;
  if ('pattern' in route) return route.pattern.replaceAll(INT_PARAM, '');
  return route.regex.source.replace(/^\^|\$$/g, '').replaceAll('\\/', '/');
}

/** The one 501 of a route whose store lacks what it needs, thrown by the gate before the role
 * check. */
async function notPorted(): Promise<void> {
  throw new HttpError(501, STORE_NOT_PORTED_MESSAGE);
}

function boundRoute(
  route: Route,
  store: HippoStore,
  onHippoDb: boolean,
  canSleep: boolean,
): BoundRoute {
  if (route.auth === 'webhook-signature') return boundWebhook(route, store);
  if (route.runsSleep === true) return canSleep ? route : { ...route, unported: true };
  if (route.storeReady !== undefined) return boundGroupRoute(route, store);
  return route.hippoDbOnly === undefined || onHippoDb ? route : { ...route, unported: true };
}

/** A group row's handler gets the request's context on the store boot proved, bound to the
 * request's session and deadline; without the group it answers 501. */
function boundGroupRoute<G extends OptionalGroup>(
  route: GroupRouteOf<G>,
  store: HippoStore,
): BoundRoute {
  const { method, auth } = route;
  if (!hasGroup(store, route.storeReady)) {
    return { method, auth, ...endpointOf(route), unported: true, handler: notPorted };
  }
  const proved: StoreWith<G> = store;
  const onProved = (r: AuthedRouteRequest): GroupRequest<G> => ({
    ...r,
    ctx: { ...r.ctx, store: r.opts.storeFor(proved) },
  });
  if ('path' in route) {
    const { path, handler } = route;
    return { method, auth, path, handler: (r: AuthedRouteRequest) => handler(onProved(r)) };
  }
  const { pattern, handler } = route;
  return { method, auth, pattern, handler: (r, params) => handler(onProved(r), params) };
}

/** A webhook is handed the connector store; it skips the gate, so without the groups its handler
 * is the 501 itself. */
function boundWebhook(route: WebhookRoute, store: HippoStore): BoundRoute {
  const { method, auth } = route;
  if (!hasGroups(store, CONNECTOR_GROUPS)) {
    return { method, auth, ...endpointOf(route), handler: webhookNotPorted };
  }
  if ('path' in route) {
    const { path, handler } = route;
    return {
      method,
      auth,
      path,
      handler: (r: RouteRequest) => handler({ ...r, store: r.opts.storeFor(store) }),
    };
  }
  const { pattern, handler } = route;
  return {
    method,
    auth,
    pattern,
    handler: (r, params) => handler({ ...r, store: r.opts.storeFor(store) }, params),
  };
}

/** A webhook's 501 drops the body it never reads, as its 404 and 401 do, so no caller holds the
 * socket open. */
async function webhookNotPorted(request: RouteRequest): Promise<void> {
  closeIfBodyUnread(request);
  await notPorted();
}

/** The row's path or pattern alone, for a row whose handler is replaced. */
function endpointOf(route: PathEndpoint<never>): { path: string } | { pattern: string } {
  return 'path' in route ? { path: route.path } : { pattern: route.pattern };
}

export function bindV1Routes(
  store: HippoStore,
  onHippoDb: boolean,
  canSleep: boolean,
): RouteLookup<BoundRoute> {
  return routeLookup(
    V1_ROUTES.map((route) => boundRoute(route, store, onHippoDb, canSleep)),
    routeMatches,
  );
}

/** Run the first /v1 route whose method and path match. */
export async function dispatchV1Route(
  r: RouteRequest,
  method: string,
  path: string,
): Promise<boolean> {
  const match = r.opts.v1Routes(method, path);
  if (match === null) return false;
  const { route, run } = match;
  noteAccess(r.req, { route: routeLabel(route) });
  await run(r);
  return true;
}

/** An add-on route with its store need settled at boot. */
export interface BoundAddonRoute {
  readonly route: AddonRoute;
  readonly ported: boolean;
}

/** The add-on routes by path; a route naming no group needs hippo.db alone. */
export function bindAddonRoutes(
  routes: readonly AddonRoute[],
  store: HippoStore,
  onHippoDb: boolean,
): ReadonlyMap<string, BoundAddonRoute> {
  return new Map(
    routes.map((route) => {
      const ported = route.storeReady === undefined ? onHippoDb : hasGroup(store, route.storeReady);
      return [route.path, { route, ported }];
    }),
  );
}

/** Core authenticates and parses before the handler runs, so an add-on route gets the same 401,
 * 400 and 501 as a core one. */
export async function dispatchAddonRoute(
  { req, res, opts }: RouteRequest,
  method: string,
  path: string,
): Promise<boolean> {
  const bound = method === 'POST' ? opts.addonRoutes.get(path) : undefined;
  if (!bound) return false;
  const { route, ported } = bound;
  noteAccess(req, { route: route.path });
  const ctx = await buildContextWithAuth(req, opts);
  if (!ported) throw new HttpError(501, STORE_NOT_PORTED_MESSAGE);
  noteAccess(req, { tenant: ctx.tenantId });
  assertLevel(route.level ?? 'editor', ctx, route.path);
  const body = await parseJsonBody(req, ctx);
  sendJson(res, 200, await route.handler({ ctx, body }));
  return true;
}

/** A route outside /v1 and the add-ons. */
export interface HostRoute {
  readonly method: string;
  readonly path: string;
}

/** Each runs where boot.ts places it around the rate limit. */
export const HOST_ROUTES = {
  health: { method: 'GET', path: '/health' },
  ready: { method: 'GET', path: '/ready' },
  mcp: { method: 'POST', path: '/mcp' },
  mcpStream: { method: 'GET', path: '/mcp/stream' },
} as const satisfies Readonly<Record<string, HostRoute>>;

/** Runs `handle` when the request is `route`'s; false when it is another route. */
export async function dispatchHostRoute(
  { req }: RouteRequest,
  request: { readonly method: string; readonly path: string },
  route: HostRoute,
  handle: () => Promise<void>,
): Promise<boolean> {
  if (request.method !== route.method || request.path !== route.path) return false;
  noteAccess(req, { route: route.path });
  await handle();
  return true;
}

/** No auth, body read or store access, so a caller with no key gets it under any store. */
export function dispatchPublicJson(
  { req, res, opts }: RouteRequest,
  method: string,
  path: string,
): boolean {
  const text = method === 'GET' ? opts.publicJsonBodies.get(path) : undefined;
  if (text === undefined) return false;
  noteAccess(req, { route: path });
  res.writeHead(200, { ...JSON_HEADERS, 'cache-control': 'no-store' });
  res.end(text);
  return true;
}
