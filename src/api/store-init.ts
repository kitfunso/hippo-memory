// Creating a store for `hippo init`, with its database, mirror folders and first-run setup, and
// reading in the memory files a team shares.

import { chunked } from '../base/util/chunked.js';
import { clock } from '../base/util/write-budget.js';
import { requireHostAdmin, type ContextWith } from './types.js';

// One group is one write transaction, and checking a file against the deleted words is slow.
const PULL_GROUP_FILES = 10;
// The start hook is killed after 30 s, on old installs 5 s; the next chat start reads the rest.
const PULL_TIME_MS = 2000;

/** Create `ctx`'s store, or bring one that exists up to `sharedFiles`, the memory files a team
 * shares: returns how many it read in. A store holds every tenant, so the host admin only. */
export async function initMemoryStore(
  ctx: ContextWith<'folderFiles'>,
  sharedFiles: readonly string[],
): Promise<number> {
  requireHostAdmin(ctx, 'Creating a store');
  await ctx.store.folderFiles.ensure();
  return (await ctx.store.folderFiles.importNew?.(sharedFiles)) ?? 0;
}

/** Reads into `ctx`'s store the memory files that a pull brought and that `merged` names; returns
 * how many. `merged` is asked only when a file is unread. A long pull goes on at the next call. */
export async function loadPulledNotes(
  ctx: ContextWith<'folderFiles'>,
  merged: () => readonly string[],
): Promise<number> {
  requireHostAdmin(ctx, 'Reading in memory files');
  const { folderFiles } = ctx.store;
  const unread = new Set(await folderFiles.unread?.());
  if (unread.size === 0) return 0;
  const names = merged().filter((name) => unread.has(name));
  const started = clock();
  let landed = 0;
  for (const group of chunked(names, PULL_GROUP_FILES)) {
    if (clock() - started >= PULL_TIME_MS) break;
    landed += (await folderFiles.importNew?.(group, { said: 'elsewhere' })) ?? 0;
  }
  return landed;
}
