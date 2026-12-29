// The local Transformers.js embedder: it imports the package and loads each model's pipeline once
// per process.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_EMBEDDING_MODEL, resolveTransformersPackage } from '../base/embeddings/local.js';
import type { EmbeddingRole } from '../base/ports/embedder.js';
import { envModelCache } from '../base/util/env.js';
import { errorFields, errorMessage, log } from '../base/util/log.js';
import { MINUTE_MS } from '../base/util/time.js';
import { PACKAGE_VERSION } from '../base/util/version.js';
import {
  createModelLoads,
  importTransformers,
  modelCacheDir,
  MODEL_LOAD_POLICY,
  ortSessionOptions,
} from './transformers.js';

/** Opens once a model's load starts downloading weights; only then does a recall stop waiting at
 * its deadline. */
interface FetchGate {
  readonly opened: Promise<void>;
  readonly open: () => void;
}

/**
 * The one call this file makes on a Transformers.js feature-extraction pipeline, and the part of
 * its tensor it reads.
 */
interface EmbeddingPipeline {
  (
    input: string,
    options: { pooling: 'cls' | 'mean'; normalize: boolean },
  ): Promise<{ data: ArrayLike<number> }>;
}

type PipelineFactory = (
  task: 'feature-extraction',
  model: string,
  options: { quantized: boolean; session_options: ReturnType<typeof ortSessionOptions> },
) => Promise<EmbeddingPipeline>;

/** The settings written on the package's `env` object. */
interface TransformersEnv {
  cacheDir?: string;
  localModelPath?: string;
  allowRemoteModels?: boolean;
}

/** The parts of the optional package's module this file reads; either export spelling may carry
 * `pipeline`. */
interface TransformersModule {
  env?: TransformersEnv;
  pipeline?: PipelineFactory;
  default?: { pipeline?: PipelineFactory };
}

/** BGE was trained with CLS pooling; everything else gets mean, the sentence-transformers
 * default, since CLS degrades mean-trained models. */
export function poolingFor(model: string): 'cls' | 'mean' {
  return /\bbge\b/i.test(model) ? 'cls' : 'mean';
}

/** e5 models only match a query to a passage when each side carries its trained prefix. */
export function prefixFor(model: string, role?: EmbeddingRole): string {
  if (!role) return '';
  if (/\be5\b/i.test(model)) {
    return role === 'query' ? 'query: ' : 'passage: ';
  }
  return '';
}

/** The optional package as the local embedder reaches it; tests hand in a stand-in. */
export interface LocalTransformers {
  /** Whether a package is installed, answered without importing it. */
  installed(): boolean;
  /** The package's module, or null when neither package is installed. */
  load(): Promise<{ readonly name: string; readonly mod: TransformersModule } | null>;
}

const INSTALLED_TRANSFORMERS: LocalTransformers = {
  installed: () => resolveTransformersPackage() !== null,
  load: () => importTransformers<TransformersModule>(),
};

// Sharing the model-load backoff is deliberate: one window, one attempt.
const INSTALL_RECHECK_MS = MODEL_LOAD_POLICY.backoffMs;

/** A package that is missing is asked about again once `retryAt` (epoch ms) has passed. */
type Availability = { readonly kind: 'yes' } | { readonly kind: 'no'; readonly retryAt: number };

export interface LocalEmbedder {
  isAvailable(): boolean;
  /** Throws, with the reason, when the model's pipeline cannot load: a provider-level failure,
   * not a per-item skip. `signal` ends the wait, never the load, and only once the load is
   * downloading: a load from disk ends soon on its own, a download may not. */
  requirePipeline(model: string, signal?: AbortSignal): Promise<void>;
  /** `text`'s vector, or `[]` when the model is missing or fails; `role` adds e5-style prefixes. */
  embed(text: string, model: string, role?: EmbeddingRole): Promise<number[]>;
  /** What `modelWeightsStamp` said just before the loaded model was read; undefined until then. */
  loadedStamp(model: string): string | undefined;
}

/** One pipeline per model for the embedder's life, since a pipeline is expensive to load. */
export function createLocalEmbedder(
  transformers: LocalTransformers = INSTALLED_TRANSFORMERS,
): LocalEmbedder {
  let state: Availability = { kind: 'no', retryAt: 0 };
  const gates = new Map<string, FetchGate>();
  const pipelines = createModelLoads<EmbeddingPipeline>(MODEL_LOAD_POLICY, warnLoadFailure);
  const stamps = new Map<string, string | undefined>();
  const load = (model: string): Promise<EmbeddingPipeline> =>
    pipelines.load(model, () =>
      stamped(stamps, model, () => createPipeline(transformers, model, gates)),
    );
  const isAvailable = (): boolean => {
    if (state.kind === 'yes') return true;
    const now = Date.now();
    if (now < state.retryAt) return false;
    state = transformers.installed()
      ? { kind: 'yes' }
      : { kind: 'no', retryAt: now + INSTALL_RECHECK_MS };
    return state.kind === 'yes';
  };
  return {
    isAvailable,
    loadedStamp: (model) => stamps.get(model),
    requirePipeline: (model, signal) =>
      waitForPipeline(load(model), signal && gateOf(gates, model).opened, signal),
    async embed(text, model, role) {
      if (!isAvailable()) return [];
      try {
        const pipe = await load(model);
        const prefix = prefixFor(model, role);
        const output = await pipe(prefix ? `${prefix}${text}` : text, {
          pooling: poolingFor(model),
          normalize: true,
        });
        return Array.from(output.data);
      } catch (err) {
        // The caller sees `[]` and names the memory; the first failure per model warns, then every
        // 100th repeat.
        log.warnThenSample(
          `local-embed:${model}`,
          `local embedding with ${model} failed: ${errorMessage(err)}`,
          errorFields(err),
        );
        return [];
      }
    },
  };
}

function warnLoadFailure(model: string, err: Error): void {
  const retry = `the next try is in ${MODEL_LOAD_POLICY.backoffMs / MINUTE_MS} minutes`;
  log.warn(
    `local embedding model ${model} did not load (${errorMessage(err)}); embeddings stay off and ${retry}`,
    errorFields(err),
  );
}

/** The model's pipeline; throws the reason it cannot load. */
async function createPipeline(
  transformers: LocalTransformers,
  model: string,
  gates: Map<string, FetchGate>,
): Promise<EmbeddingPipeline> {
  // The package is an optional peer, so the dynamic import is typed by what this file reads; a
  // missing export throws below.
  const imported = await transformers.load();
  if (!imported) throw new Error('no transformers package is installed');
  const { name, mod } = imported;
  const cache = envModelCache();
  if (cache && mod.env) {
    mod.env.cacheDir = cache;
    mod.env.localModelPath = cache;
    mod.env.allowRemoteModels = false;
  }
  const pipelineFn = mod.pipeline ?? mod.default?.pipeline;
  if (!pipelineFn) throw new Error(`${name} exports no pipeline function`);

  // The offline bundle used in egress-blocked sandboxes ships only the FP32 model, so use whichever
  // file is on disk.
  const quantized =
    !cache || fs.existsSync(path.join(cache, model, 'onnx', 'model_quantized.onnx'));
  if (fetchesWeights(mod.env, model)) gateOf(gates, model).open();
  try {
    return await pipelineFn('feature-extraction', model, {
      quantized,
      session_options: ortSessionOptions(),
    });
  } finally {
    gates.delete(model);
  }
}

/** Whether the load will download: remote models are allowed and no folder the package reads
 * holds a weight file of the model. */
function fetchesWeights(env: TransformersEnv | undefined, model: string): boolean {
  if (env?.allowRemoteModels === false) return false;
  return !weightsIn([env?.localModelPath, env?.cacheDir], model);
}

// The quantized file is what a download fetches; the offline bundle ships only the FP32 one.
const WEIGHT_FILES = ['model_quantized.onnx', 'model.onnx'];

/** A folder with no weight file, as an interrupted download leaves, does not count. */
function weightsIn(dirs: ReadonlyArray<string | undefined>, model: string): boolean {
  return dirs.some(
    (dir) =>
      dir !== undefined &&
      WEIGHT_FILES.some((file) => fs.existsSync(path.join(dir, model, 'onnx', file))),
  );
}

// A load reads these beside the onnx folder, and fetches any that is missing.
const MODEL_FILES = ['config.json', 'tokenizer.json', 'tokenizer_config.json'];

/** Whether the model's files (an ONNX weight file, config and tokenizer) are already on disk, where
 * the embedder looks for them: the HIPPO_MODEL_CACHE folder when set, else where `modelCacheDir`
 * says. Imports nothing. */
export function modelWeightsOnDisk(model: string): boolean {
  const dir = envModelCache() ?? modelCacheDir();
  if (!dir || !weightsIn([dir], model)) return false;
  return MODEL_FILES.every((file) => fs.existsSync(path.join(dir, model, file)));
}

/** Names the package, the model files with their sizes and times, and the settings a load would
 * use now; undefined while one is missing. Imports nothing. */
export function modelWeightsStamp(model: string): string | undefined {
  const dir = envModelCache() ?? modelCacheDir();
  const pkg = resolveTransformersPackage();
  if (!dir || pkg === null || !modelWeightsOnDisk(model)) return undefined;
  const files = [
    fileURLToPath(pkg.url),
    ...MODEL_FILES.map((file) => path.join(dir, model, file)),
    ...WEIGHT_FILES.map((file) => path.join(dir, model, 'onnx', file)),
  ];
  // No path: Windows spells one folder in more than one letter case.
  const seen = files.map((file) => {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat && [stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino];
  });
  const settings = [PACKAGE_VERSION, process.version, ortSessionOptions()];
  return createHash('sha256')
    .update(JSON.stringify([settings, seen]))
    .digest('hex');
}

async function stamped<T>(
  stamps: Map<string, string | undefined>,
  model: string,
  load: () => Promise<T>,
): Promise<T> {
  // Read before the load, so a file replaced meanwhile can only make the stamps differ.
  const stamp = modelWeightsStamp(model);
  const loaded = await load();
  // A first load downloads the files, so only now is there something to stamp.
  stamps.set(model, stamp ?? modelWeightsStamp(model));
  return loaded;
}

function gateOf(gates: Map<string, FetchGate>, model: string): FetchGate {
  let gate = gates.get(model);
  if (!gate) {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    gate = { opened, open };
    gates.set(model, gate);
  }
  return gate;
}

/** `done` removes the listener when the wait ends without an abort, so a long-lived signal
 * collects none. */
function rejectOnAbort(signal: AbortSignal, done: AbortSignal): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true, signal: done });
    }
  });
}

async function waitForPipeline(
  loading: Promise<EmbeddingPipeline>,
  downloading?: Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const left = new AbortController();
  try {
    await (downloading && signal
      ? Promise.race([loading, downloading.then(() => rejectOnAbort(signal, left.signal))])
      : loading);
  } catch (err) {
    // The download goes on, and the first call after it lands gets the model.
    if (signal?.aborted && err === signal.reason) throw err;
    throw new Error(`local embedding model did not load: ${errorMessage(err)}`, { cause: err });
  } finally {
    left.abort();
  }
}

/** The process's embedder, shared by every provider and caller so each model loads once. */
export const sharedLocalEmbedder = createLocalEmbedder();

/** Embeds `text` with the local model, or returns `[]` when Transformers.js is missing or fails;
 * `role` adds e5-style prefixes. */
export function getEmbedding(
  text: string,
  model = DEFAULT_EMBEDDING_MODEL,
  role?: EmbeddingRole,
): Promise<number[]> {
  return sharedLocalEmbedder.embed(text, model, role);
}
