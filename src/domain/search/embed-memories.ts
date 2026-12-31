// Embeds memories into the vector index: picks the adapter for a target and runs embedAll and embedMemoryInto on it.
import type { MemoryEntry } from '../../base/memory/entry.js';
import type { InfraPorts } from '../../base/ports/infra.js';
import { rankStrength } from './boosts.js';
import type { ConfiguredFolder } from '../../base/config/configured-folder.js';
import type { EmbedderFor, EmbeddingProvider } from '../../base/ports/embedder.js';
import type { EmbeddingsConfig } from '../../base/config/config.js';
import type { StoreWith } from '../../base/ports/store.js';
import { wallMs } from '../../base/util/deadline.js';
import { errorMessage, log, errorFields } from '../../base/util/log.js';
import type { FailureNotices } from '../../base/util/failure-notices.js';
import { warnEmbedFailureOnce } from './embed-failures.js';
import { type IndexRows, type IndexEmbedTarget, indexAdapter } from './embed-index-target.js';
import { type StoreEmbedTarget, storeAdapter } from './embed-store-target.js';
import type { DetachedWork } from './detached-work.js';

/** `off` is a provider that is disabled or not installed, which is a choice; `failed` is a
 * memory that stays out of the vector index. */
export type EmbedOutcome = 'indexed' | 'off' | 'failed';

/** Where vectors go: a store's own index under its lock, or a store's vector groups, with the
 * embeddings config that names the provider and the embedder that builds it. A store with
 * neither has no target, and its rows stay out of every vector search. */
export type EmbedTarget = IndexEmbedTarget | StoreEmbedTarget;

/** The embeddings config, the root's embedder and the failures the root warned about, which
 * every target carries. */
export interface EmbedWith {
  readonly embeddings: EmbeddingsConfig;
  readonly embedderFor: EmbedderFor;
  readonly failureNotices: FailureNotices;
}

/** The root's eval switches and clock, which score the particles a vector write seeds, and its
 * warned failures. */
export type EmbedRun = Pick<InfraPorts, 'evalSwitches' | 'clock' | 'failureNotices'>;

/** The store's own index when it keeps one, else its vector groups, whose seeded particles score
 * under `run`; undefined for a store with neither. */
export function folderEmbedTarget(
  { store, config, embedderFor }: ConfiguredFolder<EmbedStore>,
  { evalSwitches: switches, clock, failureNotices }: EmbedRun,
): EmbedTarget | undefined {
  const { embeddingIndex, vectors, vectorWrites } = store;
  const { embeddings } = config;
  if (embeddingIndex !== undefined) {
    const rows: IndexRows = { entriesByIds: (ids, tenantId) => store.entriesByIds(ids, tenantId) };
    return { embeddingIndex, rows, embeddings, embedderFor, failureNotices };
  }
  if (vectors === undefined || vectorWrites === undefined) return undefined;
  const strength = rankStrength({ switches, runtime: config.runtime });
  const groups = { vectors, vectorWrites };
  return { groups, embeddings, embedderFor, failureNotices, strength, clock };
}

/** A store an embed reaches: its own index, else its vector groups; it may keep neither. */
export type EmbedStore = StoreWith<never, 'embeddingIndex' | 'vectors' | 'vectorWrites'>;

/** The rows, in id order, that a search for a missing vector may take. */
export interface MissingRows {
  readonly after?: string;
  readonly upTo?: string;
  readonly wanted: (entry: MemoryEntry) => boolean;
}

/** What embedding one memory and every memory does on a target: the folder index under its lock, or
 * a store's vector groups under the same per-index turn. */
export interface EmbedAdapter {
  one(provider: EmbeddingProvider, entry: MemoryEntry): Promise<EmbedOutcome>;
  /** Finds and embeds in one turn, so that no other writer embeds the row too; null when none is left. */
  nextMissing(
    provider: EmbeddingProvider,
    rows: MissingRows,
  ): Promise<{ readonly id: string; readonly outcome: EmbedOutcome } | null>;
  all(provider: EmbeddingProvider): Promise<number>;
}

function adapterFor(on: EmbedTarget): EmbedAdapter {
  return 'groups' in on ? storeAdapter(on) : indexAdapter(on);
}

/** The target's provider when it can embed, else why not; a bad config warns once. */
function usableProvider(
  on: EmbedTarget,
  model?: string,
): { readonly provider: EmbeddingProvider } | { readonly unusable: 'off' | 'failed' } {
  try {
    const provider = on.embedderFor(on.embeddings, { model });
    return provider.isAvailable() ? { provider } : { unusable: 'off' };
  } catch (err) {
    warnEmbedFailureOnce(on.failureNotices, 'config', errorMessage(err), err);
    return { unusable: 'failed' };
  }
}

/** Embed a single memory entry and cache the result in the embedding index; with a store,
 * through its vectorWrites. Resolves whatever fails, so a caller that fires and forgets stays
 * safe; the outcome says whether the memory reached the index. */
export async function embedMemoryInto(
  on: EmbedTarget | undefined,
  entry: MemoryEntry,
  model?: string,
): Promise<EmbedOutcome> {
  if (on === undefined) return 'off';
  const usable = usableProvider(on, model);
  if ('unusable' in usable) return usable.unusable;
  return adapterFor(on).one(usable.provider, entry);
}

const MAX_MISSING_TRIES = 100;
const MAX_MISSES_IN_A_ROW = 3;

/** `until` is the wall time after which the run starts no other row. */
export interface EmbedMissingRun {
  readonly wanted: MissingRows['wanted'];
  readonly startId: string;
  readonly until: number;
}

/** Resolves whatever fails; `more` says that it stopped at its cap or at `until`. */
export async function embedMissing(
  on: EmbedTarget | undefined,
  { wanted, startId, until }: EmbedMissingRun,
): Promise<{ notes: number; more: boolean }> {
  let notes = 0;
  if (on === undefined) return { notes, more: false };
  const usable = usableProvider(on);
  if ('unusable' in usable) return { notes, more: false };
  let tries = 0;
  let misses = 0;
  try {
    for (const span of [{ after: startId }, { upTo: startId }]) {
      let rows: MissingRows = { ...span, wanted };
      while (misses < MAX_MISSES_IN_A_ROW) {
        if (tries === MAX_MISSING_TRIES || wallMs() >= until) return { notes, more: true };
        const next = await adapterFor(on).nextMissing(usable.provider, rows);
        if (next === null) break;
        tries += 1;
        rows = { ...rows, after: next.id };
        misses = next.outcome === 'indexed' ? 0 : misses + 1;
        if (misses === 0) notes += 1;
      }
    }
  } catch (err) {
    warnEmbedFailureOnce(on.failureNotices, 'index', errorMessage(err), err);
  }
  return { notes, more: false };
}

/** embedMemory for a write that does not wait on its vector: `detached` keeps the embed until its
 * root settles it. A rejection outside embedMemory's own handling is logged here. */
export function embedMemoryDetached(
  on: EmbedTarget | undefined,
  entry: MemoryEntry,
  detached: DetachedWork,
): void {
  detached.detach(
    embedMemoryInto(on, entry).catch((err) =>
      log.warn(`embedding ${entry.id} failed unexpectedly`, errorFields(err)),
    ),
  );
}

/** Throws when an unavailable provider is a misconfiguration rather than an intentional no-op. */
function throwIfProviderKeyMissing(cfg: EmbeddingsConfig, provider: EmbeddingProvider): void {
  // An enabled API provider is unavailable only when its own read finds no key: a misconfiguration,
  // surfaced so callers of the exported embedAll() learn nothing was written. Local-not-installed
  // and enabled=false stay silent no-ops.
  if (provider.kind !== 'local' && cfg.enabled !== false && provider.keyEnv !== undefined) {
    throw new Error(
      `Embedding provider '${provider.kind}' is configured but ${provider.keyEnv} is not set.`,
    );
  }
}

/** Embeds every entry with no cached vector, prunes vectors of deleted memories, and returns how
 * many it embedded; `provider` defaults to the one the target's embedder builds. With a store,
 * every tenant's memories with no vector for the provider's model go through its `vectorWrites`. */
export async function embedAll(
  on: EmbedTarget | undefined,
  model?: string,
  givenProvider?: EmbeddingProvider,
): Promise<number> {
  if (on === undefined) return 0;
  const cfg = on.embeddings;
  const provider = givenProvider ?? on.embedderFor(cfg, { model });
  if (!provider.isAvailable()) {
    throwIfProviderKeyMissing(cfg, provider);
    return 0;
  }
  return adapterFor(on).all(provider);
}
