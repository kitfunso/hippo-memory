// The write half of `hippo refine`: the model call stays with the caller, the rewritten row is
// stored here.

import { REFINED_TAG, type MemoryEntry } from '../../base/memory/entry.js';
import { isSuperseded } from '../../base/memory/liveness.js';
import { indexWritten } from '../detached.js';
import type { Context } from '../types.js';

/**
 * Store a model's rewrite of a merged memory: the new text replaces the old one, and the row gains
 * the refined tag once. False, and nothing written, when the row was forgotten, replaced or edited
 * while the model wrote.
 */
export async function storeRefinement(
  ctx: Context,
  entry: MemoryEntry,
  refined: string,
): Promise<boolean> {
  const [now] = await ctx.store.entriesByIds([entry.id], entry.tenantId);
  if (!now || now.content !== entry.content || isSuperseded(now)) return false;
  const tags = now.tags.includes(REFINED_TAG) ? now.tags : [...now.tags, REFINED_TAG];
  const rewritten = { ...now, content: refined, tags };
  await ctx.store.entryWrites.writeEntry({ entry: rewritten, actor: ctx.actor.subject });
  // The row keeps its id, so `hippo embed` would take the old text's vector for this one's.
  await indexWritten(ctx, rewritten);
  return true;
}
