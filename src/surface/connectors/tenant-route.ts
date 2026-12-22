// The tenant a webhook lands in, by one rule for every connector: its routing rows, else the host's
// on an install that registered none.
import type { ConnectorStore } from './ingest.js';
import type { RouteQuery } from '../../base/ports/store/connectors.js';

/** The host's tenant, which the root resolved, and the root's allow-unknown escape for the
 * connector. */
export interface RouteFallback {
  readonly hostTenant: string;
  readonly allowUnknown: boolean;
}

/** The tenant that captures of a source land in, or null when the routing rows leave it out. */
export async function resolveTenant(
  store: Pick<ConnectorStore, 'connectorEvents'>,
  query: RouteQuery,
  { hostTenant, allowUnknown }: RouteFallback,
): Promise<string | null> {
  const route = await store.connectorEvents.route(query);
  if (route.tenantId !== null) return route.tenantId;
  const routes =
    route.routes === 0 && query.connector === 'github' && query.installationId
      ? await githubRouteRows(store)
      : route.routes;
  return routes === 0 || allowUnknown ? hostTenant : null;
}

async function githubRouteRows(store: Pick<ConnectorStore, 'connectorEvents'>): Promise<number> {
  const route = await store.connectorEvents.route({
    connector: 'github',
    installationId: null,
    repoFullName: null,
  });
  return route.tenantId === null ? route.routes : 1;
}
