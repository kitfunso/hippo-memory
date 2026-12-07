import { contextReach, type Context, type ContextReach } from '../api/types.js';
import { loadConfig } from '../host/config-file.js';
import type { EmbedderFor } from '../base/ports/embedder.js';
import { hasGroup, type HippoStore } from '../base/ports/store.js';
import { entryHost } from './entry-infra.js';
import { defaultReach } from './open-store.js';

async function folderReach(
  store: HippoStore,
  embedderFor: EmbedderFor,
  shared: true | undefined,
): Promise<ContextReach | undefined> {
  if (!hasGroup(store, 'folderFiles')) return undefined;
  const { folder } = await store.folderFiles.home();
  const reach = defaultReach({
    hippoRoot: folder,
    store,
    shared,
    openGlobal: undefined,
    host: entryHost(),
  });
  const ledger = hasGroup(store, 'ledger')
    ? { ledger: store.ledger, folderFiles: store.folderFiles, config: loadConfig(folder) }
    : undefined;
  return contextReach(reach, loadConfig, embedderFor, ledger);
}

export async function withEntryReach<C extends Pick<Context, 'store' | 'reach' | 'infra'>>(
  ctx: C,
  shared: true | undefined,
): Promise<C> {
  if (ctx.reach !== undefined) return ctx;
  return { ...ctx, reach: await folderReach(ctx.store, ctx.infra.embedderFor, shared) };
}
