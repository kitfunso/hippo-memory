// The query vector a hook on this host asks of the served process, whose model is already loaded.
import type { DetachedWork } from '../../domain/search/detached-work.js';
import type { Context } from '../types.js';

// The hook that asked now loads the same model itself, and a load beside it would slow both.
const LOAD_AFTER_MS = 2_000;

/** The keepers whose process has a load planned, so asks inside the delay plan no second one. */
const planned = new WeakSet<DetachedWork>();

/** The vector of `text` from the local model in memory, or null when this process holds none loaded
 * from the files `weights` names. The first ask plans that load and does not wait. */
export async function loadedQueryVector(
  ctx: Context,
  text: string,
  weights: string,
): Promise<readonly number[] | null> {
  const provider = ctx.infra.embedderFor(ctx.config.embeddings);
  const loaded = provider.loadedStamp?.();
  if (loaded === weights) return (await provider.embed([text], 'query'))[0] ?? null;
  const { detached } = ctx;
  if (detached === undefined || planned.has(detached)) return null;
  if (loaded === undefined && provider.weightsStamp?.() === weights) {
    planned.add(detached);
    const load = () => {
      planned.delete(detached);
      detached.detach(provider.embed([text], 'query'));
    };
    setTimeout(load, LOAD_AFTER_MS).unref();
  }
  return null;
}
