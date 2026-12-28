// Creating a store for `hippo init`: the database, its mirror folders and first-run setup.

import { requireHostAdmin, type ContextWith } from './types.js';

/** Create `ctx`'s store, or bring one that exists up to its folder: returns how many memory files
 * it read in that had no row. A store holds every tenant, so the host admin only. */
export async function initMemoryStore(ctx: ContextWith<'folderFiles'>): Promise<number> {
  requireHostAdmin(ctx, 'Creating a store');
  await ctx.store.folderFiles.ensure();
  return (await ctx.store.folderFiles.importNew?.()) ?? 0;
}
