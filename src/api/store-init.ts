// Creating a store for `hippo init`: the database, its mirror folders and first-run setup.

import { requireHostAdmin, type ContextWith } from './types.js';

/** Create `ctx`'s store, or bring one that exists up to `sharedFiles`, the memory files a team
 * shares in the store's folder or in `from`: returns how many it read in. A store holds every
 * tenant, so the host admin only. */
export async function initMemoryStore(
  ctx: ContextWith<'folderFiles'>,
  sharedFiles: readonly string[],
  from?: string,
): Promise<number> {
  requireHostAdmin(ctx, 'Creating a store');
  await ctx.store.folderFiles.ensure();
  return (await ctx.store.folderFiles.importNew?.(sharedFiles, from)) ?? 0;
}
