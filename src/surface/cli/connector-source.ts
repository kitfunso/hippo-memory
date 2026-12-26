import type { Actor } from '../../api/index.js';
import type { EntryInfraPorts } from '../../api/types.js';
import type { CallerState } from '../../api/callers.js';
import type { HippoConfig } from '../../base/config/config.js';
import type { InfraPorts } from '../../base/ports/infra.js';
import type { HippoStore } from '../../base/ports/store-index.js';
import { requireGroups } from '../../base/ports/store.js';
import type { DetachedWork } from '../../domain/search/detached-work.js';
import {
  CONNECTOR_GROUPS,
  type ConnectorContext,
  type ConnectorStore,
  type ImportCounts,
} from '../connectors/ingest.js';
import { cliApiContext, cliStore } from './api-context.js';

/** What an import did, for a caller that prints its own next step. */
export type ImportReport =
  | ({ readonly kind: 'imported' } & Readonly<ImportCounts>)
  | { readonly kind: 'unmapped-workspace'; readonly teamId: string };

export interface ConnectorSource {
  readonly tenantId: string;
  readonly store: () => ConnectorStore;
  readonly context: (actor: Actor) => ConnectorContext;
  /** Set: core calls it and prints no next step. Not set: core prints the `hippo` command. */
  readonly report?: (r: ImportReport) => void;
}

/** What `runConnectorCommand` takes: the store and tenant a verb runs on, with the config and ports
 * of the root that opened the store. */
export interface ConnectorEntryContext {
  readonly tenantId: string;
  readonly store: HippoStore;
  readonly config: HippoConfig;
  /** The machine, model and embedder ports; unset, the entry fills in the real ones. */
  readonly infra?: EntryInfraPorts;
  /** The root's per-caller state; with an auto-sleep host in it a write starts auto-sleep. */
  readonly callers?: CallerState;
  /** Where the root settles work a call hands off, such as an embed. */
  readonly detached?: DetachedWork;
  /** Set: core calls it and prints no next step. Not set: core prints the `hippo` command. */
  readonly report?: (r: ImportReport) => void;
}

export function cliConnectorSource(hippoRoot: string, tenantId: string): ConnectorSource {
  return {
    tenantId,
    store: () => cliStore(hippoRoot),
    context: (actor) => ({ ...cliApiContext(hippoRoot, tenantId), actor }),
  };
}

export function entryConnectorSource(
  ctx: ConnectorEntryContext & { readonly infra: InfraPorts },
): ConnectorSource {
  const store = requireGroups(ctx.store, CONNECTOR_GROUPS);
  return {
    tenantId: ctx.tenantId,
    store: () => store,
    report: ctx.report,
    context: (actor) => ({ ...ctx, store, actor }),
  };
}
