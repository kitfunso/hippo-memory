// Work an api call starts and does not wait on goes to the keeper its root set on the Context.
import type { MemoryEntry } from '../base/memory/entry.js';
import { DetachedSet } from '../base/util/detached-set.js';
import { log } from '../base/util/log.js';
import type { DetachedWork } from '../domain/search/detached-work.js';
import {
  embedMemoryInto,
  folderEmbedTarget,
  type EmbedOutcome,
  type EmbedTarget,
} from '../domain/search/embed-memories.js';
import type { Context } from './types.js';

/** Runs `start` with the root's keeper of detached work; a context with none gets one of the
 * call's own, which settles before the call returns, so no work outlives the call unowned. */
export async function withDetached<T>(
  ctx: Pick<Context, 'detached'>,
  start: (detached: DetachedWork) => T | Promise<T>,
): Promise<T> {
  if (ctx.detached !== undefined) return start(ctx.detached);
  const own = new DetachedSet();
  try {
    return await start(own);
  } finally {
    await own.settle();
  }
}

/** Where the Context's vectors go; undefined for a store that keeps none. */
export function embedTargetOf({ store, config, infra }: Context): EmbedTarget | undefined {
  return folderEmbedTarget({ store, config, embedderFor: infra.embedderFor }, infra);
}

/** Best-effort and slow (a model load or a network call); a row left out of the index is logged. */
export async function indexInBackground(ctx: Context, entry: MemoryEntry): Promise<EmbedOutcome> {
  const outcome = await embedMemoryInto(embedTargetOf(ctx), entry);
  if (outcome === 'failed') {
    log.warn(
      `memory ${entry.id} is stored but not in the vector index, ` +
        `so recall by meaning will miss it; run 'hippo embed' to index it`,
    );
  }
  return outcome;
}

/** Embeds a row a write just stored, kept by the Context's keeper so the write does not wait. */
export function indexWritten(ctx: Context, entry: MemoryEntry): Promise<void> {
  return withDetached(ctx, (detached) => {
    detached.detach(indexInBackground(ctx, entry));
  });
}
