// The meaning step of prompt recall: the nearest rows of each usable store join its candidates.
import { DEFAULT_EMBEDDING_MODEL } from '../../base/embeddings/local.js';
import { indexedModel, indexNeedsRebuild } from '../../base/embeddings/index-identity.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import type { EmbeddingProvider } from '../../base/ports/embedder.js';
import { VECTOR_CANDIDATE_LIMIT } from '../../base/ports/store/vectors.js';
import { cosineOf } from '../../base/rank/cosine.js';
import { PROMPT_RECALL_MAX_CHARS } from '../../base/rank/prompt-recall.js';
import { wallMs } from '../../base/util/deadline.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { redactSecretsStrict } from '../../base/util/secret-detect.js';
import { rethrowIfStoreBlocked } from '../../base/util/store-blocked.js';
import { vectorSourceOf } from '../../domain/search/hybrid.js';
import { vectorCandidatesOutside, type VectorSource } from '../../domain/search/vector.js';
import type { Context } from '../types.js';
import type { ContextPlan } from './context-plan.js';
import type { ContextAdmission, ContextPools } from './context-pools.js';
import type { EarlyRead } from '../../base/util/early-read.js';
import { contextVectorSpec, globalVectorSource } from './context-search.js';
import type { ContextOptions } from './context-types.js';

/** The stores whose vectors can answer a prompt, and the prompt's vector once its load has begun. */
export interface StartedMeaning {
  readonly usable: readonly UsableStore[];
  readonly early: EarlyRead<number[]> | undefined;
}

/** Starts the prompt's vector beside the store reads. Null when no store can use one. */
export async function startMeaning(
  ctx: Context,
  opts: ContextOptions,
  plan: ContextPlan,
): Promise<StartedMeaning | null> {
  if (opts.loadModelBy === undefined) return null;
  try {
    const usable = await usableStores(ctx, plan);
    if (usable.length === 0 || wallMs() > opts.loadModelBy) return null;
    return { usable, early: usable[0].provider.startQuery?.(promptText(opts), opts.loadModelBy) };
  } catch (err) {
    rethrowIfStoreBlocked(err);
    log.debug(
      `context meaning start failed: ${redactSecretsStrict(errorMessage(err))}`,
      errorFields(err, redactSecretsStrict),
    );
    return null;
  }
}

const promptText = (opts: ContextOptions): string =>
  (opts.prompt ?? '').slice(0, PROMPT_RECALL_MAX_CHARS);

/** The prompt's vector: the early one, else one from the provider while a load may still start. */
async function promptVector(
  opts: ContextOptions,
  { usable, early }: StartedMeaning,
): Promise<readonly number[]> {
  try {
    if (early) return await early.take();
  } catch (err) {
    log.debug(
      `the early prompt vector failed: ${redactSecretsStrict(errorMessage(err))}`,
      errorFields(err, redactSecretsStrict),
    );
  }
  // Read once, last before the model load, which is one native call no timer can end.
  if (opts.loadModelBy === undefined || wallMs() > opts.loadModelBy) return [];
  return (await usable[0].provider.embed([promptText(opts)], 'query'))[0] ?? [];
}

export interface MeaningRecallOptions {
  readonly started?: StartedMeaning | null;
  readonly opts: ContextOptions;
  readonly plan: ContextPlan;
  readonly pools: ContextPools;
  readonly admission: ContextAdmission;
}

export interface MeaningRecall {
  readonly pools: ContextPools;
  /** Cosine to the prompt by memory id; null = the word gate decides alone. */
  readonly scores: ReadonlyMap<string, number> | null;
}

interface UsableStore {
  readonly side: keyof ContextPools;
  readonly source: VectorSource;
  readonly provider: EmbeddingProvider;
}

/** Adds each usable store's nearest admitted rows to its recall candidates and scores them all.
 * Any failure but a blocked store leaves the pools as they came, with null scores. */
export async function meaningRecall(
  ctx: Context,
  options: MeaningRecallOptions,
): Promise<MeaningRecall> {
  const { opts, pools, started } = options;
  const unscored: MeaningRecall = { pools, scores: null };
  if (!started) return unscored;
  try {
    const vector = await promptVector(opts, started);
    return vector.length === 0
      ? unscored
      : await scorePools(ctx, options, {
          usable: started.usable,
          vector,
        });
  } catch (err) {
    rethrowIfStoreBlocked(err);
    // Debug only: this runs on every prompt, and the word gate still answers.
    log.debug(
      `prompt recall by meaning skipped: ${redactSecretsStrict(errorMessage(err))}`,
      errorFields(err, redactSecretsStrict),
    );
    return unscored;
  }
}

/** The stores whose own config names the default local model, with that model on disk and an
 * index it built. */
async function usableStores(ctx: Context, plan: ContextPlan): Promise<UsableStore[]> {
  const sources: Array<readonly [keyof ContextPools, VectorSource | undefined]> = [];
  if (plan.hasLocal) {
    const local = vectorSourceOf({
      store: plan.local.store,
      config: plan.config,
      onHippoDb: ctx.reach?.isHippoDb,
      embedderFor: ctx.infra.embedderFor,
    });
    sources.push(['local', local]);
  }
  if (plan.hasGlobal && !plan.primaryIsGlobal) sources.push(['global', globalVectorSource(ctx)]);
  const usable: UsableStore[] = [];
  for (const [side, source] of sources) {
    if (source === undefined) continue;
    const provider = source.provider();
    // The id test keeps the prompt on this computer: an API provider's id names its service.
    if (provider.id !== DEFAULT_EMBEDDING_MODEL || !provider.isAvailable()) continue;
    if (!provider.weightsOnDisk?.()) continue;
    const index = await source.vectors.embeddingIndexState();
    if (!index.hasVectors || indexNeedsRebuild(indexedModel(index), provider.id)) continue;
    usable.push({ side, source, provider });
  }
  return usable;
}

interface ScorePoolsOptions {
  readonly usable: readonly UsableStore[];
  readonly vector: readonly number[];
}

async function scorePools(
  ctx: Context,
  { plan, pools, admission }: MeaningRecallOptions,
  { usable, vector }: ScorePoolsOptions,
): Promise<MeaningRecall> {
  const admit = (e: MemoryEntry): boolean => e.tenantId === ctx.tenantId && admission.admit(e);
  const scores = new Map<string, number>();
  const merged: ContextPools = { ...pools };
  // Global first: for an id both stores hold, the local row is the one sent, so its score wins.
  for (const side of ['global', 'local'] as const) {
    const recall = [...(merged[side].recall ?? [])];
    if (side === 'local') for (const e of recall) scores.delete(e.id);
    const found = usable.find((u) => u.side === side);
    if (found === undefined) continue;
    const { vectors } = found.source;
    const added = await vectorCandidatesOutside(vectors, recall, vector, {
      ...contextVectorSpec(ctx, plan, admit),
      origin: side === 'global' ? plan.globalOrigin : plan.originProject,
      // The read cannot filter pins, so they must not use up the places.
      limit: VECTOR_CANDIDATE_LIMIT + pools[side].entries.filter((e) => e.pinned).length,
    });
    const all = [...recall, ...added];
    for (const [id, v] of await vectors.stored(
      'vectors',
      all.map((e) => e.id),
    )) {
      scores.set(id, cosineOf(vector, v));
    }
    merged[side] = { ...merged[side], recall: all };
  }
  return { pools: merged, scores };
}
