/** Pluggable embedding providers; local `@huggingface/transformers` is the zero-dependency
 * default, OpenAI / Voyage / Cohere are opt-in via native `fetch`. Local `id` is the bare model
 * string, API `id` is `${kind}:${model}`; the stored identity adds `#t<N>`
 * (`embeddingIndexIdentity`), so changes reindex. `embed()` MAY throw on hard transport/auth
 * failure so a reindex aborts atomically; hot paths wrap it and fall back to BM25. */

import { truncateCodePointSafe } from '../base/util/limits.js';
import { DEFAULT_EMBEDDING_MODEL, resolveEmbeddingModel } from '../base/embeddings/local.js';
import type {
  EmbedCallOptions,
  EmbeddingProvider,
  EmbeddingProviderKind,
  EmbeddingRole,
} from '../base/ports/embedder.js';
import { envByName } from '../base/util/env.js';
import type { EmbeddingsConfig } from '../base/config/config.js';
import { errorMessage, log, errorFields } from '../base/util/log.js';
import { redactSecretsStrict } from '../base/util/secret-detect.js';
import type { JsonValue } from '../base/util/json.js';
import { readCappedJson, readCappedText } from '../base/util/capped-json.js';
import { parseOutboundUrl } from '../base/util/net.js';

import { ZERO_NORM, norm } from '../base/rank/cosine.js';
import type { EarlyRead } from '../base/util/early-read.js';
import { fetchWithRetry } from './http-retry.js';
import { startOnThread } from './model-thread.js';
import {
  createLocalEmbedder,
  type LocalEmbedder,
  type LocalTransformers,
  modelWeightsOnDisk,
  modelWeightsStamp,
  sharedLocalEmbedder,
} from './local-embedder.js';

const ERROR_DETAIL_CHARS = 300;
// An error body is read for its first lines only; 4x leaves room for multi-byte text.
const ERROR_BODY_MAX_BYTES = ERROR_DETAIL_CHARS * 4;
// 16,384 dimensions at 32 bytes a number: four times a 4,096-dimension model.
const EMBED_REPLY_BYTES_PER_INPUT = 512 * 1024;
const EMBED_REPLY_BASE_BYTES = 64 * 1024;

export const API_PROVIDER_KINDS: readonly EmbeddingProviderKind[] = ['openai', 'voyage', 'cohere'];

function isApiProviderKind(x: string): x is 'openai' | 'voyage' | 'cohere' {
  return x === 'openai' || x === 'voyage' || x === 'cohere';
}

const DEFAULT_API_BATCH_SIZE = 64;
/** Per-request timeout for API embedding calls. A provider/proxy that accepts the connection but never responds must
 *  not hang embed/recall indefinitely. */
const REQUEST_TIMEOUT_MS = 30_000;
// Under a caller's deadline a longer Retry-After hands the reply back at once; the remote rerankers
// use the same cap.
const DEADLINE_RETRY_WAIT_CAP_MS = 2_000;

class LocalEmbeddingProvider implements EmbeddingProvider {
  readonly kind = 'local' as const;
  constructor(
    readonly model: string,
    private readonly enabled: boolean,
    private readonly embedder: LocalEmbedder,
  ) {}
  get id(): string {
    return this.model;
  }
  isAvailable(): boolean {
    return this.enabled && this.embedder.isAvailable();
  }
  weightsOnDisk(): boolean {
    return modelWeightsOnDisk(this.model);
  }
  weightsStamp(): string | undefined {
    return modelWeightsStamp(this.model);
  }
  loadedStamp(): string | undefined {
    return this.embedder.loadedStamp(this.model);
  }
  startQuery(text: string, loadBy: number): EarlyRead<number[]> | undefined {
    return this.model === DEFAULT_EMBEDDING_MODEL ? startOnThread(text, loadBy) : undefined;
  }
  async embed(
    texts: string[],
    role?: EmbeddingRole,
    call: EmbedCallOptions = {},
  ): Promise<number[][]> {
    // A model that cannot load fails the call, as an API outage does; items then run one at a time
    // on the shared pipeline.
    if (texts.length > 0) await this.embedder.requirePipeline(this.model, call.signal);
    const out: number[][] = [];
    for (const text of texts) {
      out.push(await this.embedder.embed(text, this.model, role));
    }
    return out;
  }
}

/** POST body for an embeddings request. Each provider's `buildBody` populates only the fields its API expects; the rest
 *  stay unset. */
interface EmbeddingRequestBody {
  model: string;
  input?: string[];
  input_type?: string;
  texts?: string[];
  embedding_types?: string[];
}

/** OpenAI and Voyage both respond `{ data: [{ embedding: number[] }] }`. */
interface VectorArrayResponse {
  data?: Array<{ embedding?: number[] }>;
}

/** Cohere v2: `{ embeddings: { float: number[][] } }`. */
interface CohereEmbeddingsResponse {
  embeddings?: { float?: number[][] };
}

interface ApiProviderSpec {
  keyEnv: string;
  defaultBaseUrl: string;
  /** Endpoint path appended to baseUrl ('embeddings' for OpenAI/Voyage, 'embed' for Cohere). */
  path: string;
  /** Provider flagship model, used when config selects the provider but no API model. */
  defaultModel: string;
  /** Build the POST body for a batch of texts. */
  buildBody(model: string, texts: string[], role?: EmbeddingRole): EmbeddingRequestBody;
  /** Extract the ordered vectors from the parsed JSON response. */
  extractVectors(json: JsonValue): number[][];
}

const API_PROVIDER_SPECS = {
  openai: {
    keyEnv: 'OPENAI_API_KEY',
    defaultBaseUrl: 'https://api.openai.com/v1',
    path: 'embeddings',
    defaultModel: 'text-embedding-3-large',
    // OpenAI has no asymmetric query/passage input type for embeddings.
    buildBody: (model, texts) => ({ model, input: texts }),
    extractVectors: (json) => {
      // SAFETY: OpenAI's documented embeddings envelope; embedChunk validates vector count and
      // non-emptiness afterward, so a malformed response degrades to [] here and throws there.
      const data = (json as VectorArrayResponse).data ?? [];
      return data.map((d) => d.embedding ?? []);
    },
  },
  voyage: {
    keyEnv: 'VOYAGE_API_KEY',
    defaultBaseUrl: 'https://api.voyageai.com/v1',
    path: 'embeddings',
    defaultModel: 'voyage-3',
    buildBody: (model, texts, role) => {
      const body: EmbeddingRequestBody = { model, input: texts };
      if (role) body.input_type = role === 'query' ? 'query' : 'document';
      return body;
    },
    extractVectors: (json) => {
      // SAFETY: Voyage's documented embeddings envelope; embedChunk validates vector count and
      // non-emptiness afterward, so a malformed response degrades to [] here and throws there.
      const data = (json as VectorArrayResponse).data ?? [];
      return data.map((d) => d.embedding ?? []);
    },
  },
  cohere: {
    keyEnv: 'COHERE_API_KEY',
    defaultBaseUrl: 'https://api.cohere.com/v2',
    path: 'embed',
    defaultModel: 'embed-v4.0',
    buildBody: (model, texts, role) => ({
      model,
      texts,
      input_type: role === 'query' ? 'search_query' : 'search_document',
      embedding_types: ['float'],
    }),
    extractVectors: (json) => {
      // Cohere v2 shape: { embeddings: { float: number[][] } }
      // SAFETY: documented v2 envelope; embedChunk validates the vectors afterward, so a malformed response degrades to
      // [] here and throws there.
      const emb = (json as CohereEmbeddingsResponse).embeddings;
      return emb?.float ?? [];
    },
  },
} satisfies Record<'openai' | 'voyage' | 'cohere', ApiProviderSpec>;

/** How a provider answers an input over its limit. */
const TOO_LONG_STATUSES: ReadonlySet<number> = new Set([400, 413]);
/** Under the 8,192 tokens of OpenAI's models even at one token a character. */
const RESEND_CHARS = 8_000;
/** What a cut through an emoji leaves, which is no valid text to send. */
const HALF_PAIR_AT_END = /[\uD800-\uDBFF]$/;

/** Remove a secret substring from any string before it surfaces in an error. */
function redact(text: string, secret: string | undefined): string {
  if (!secret) return text;
  return text.split(secret).join('***');
}

/** A cause with the key cut out: the caught error's own text or cause chain can echo the
 * Authorization header. */
function redactedCause<E>(err: E, key: string | undefined): Error {
  const copy = new Error(redact(errorMessage(err), key));
  if (err instanceof Error) copy.name = err.name;
  return copy;
}

function l2normalize(v: number[]): number[] {
  const length = norm(v);
  if (length < ZERO_NORM) return v;
  return v.map((x) => x / length);
}

interface ApiProviderSettings {
  readonly kind: 'openai' | 'voyage' | 'cohere';
  readonly model: string;
  readonly baseUrl: string;
  readonly batchSize: number;
  readonly enabled: boolean;
}

class ApiEmbeddingProvider implements EmbeddingProvider {
  readonly kind: 'openai' | 'voyage' | 'cohere';
  readonly model: string;

  constructor(private readonly settings: ApiProviderSettings) {
    this.kind = settings.kind;
    this.model = settings.model;
  }

  get id(): string {
    return `${this.kind}:${this.model}`;
  }

  get keyEnv(): string {
    return API_PROVIDER_SPECS[this.kind].keyEnv;
  }

  isAvailable(): boolean {
    return this.settings.enabled && !!envByName(this.keyEnv)?.trim();
  }

  async embed(
    texts: string[],
    role?: EmbeddingRole,
    call: EmbedCallOptions = {},
  ): Promise<number[][]> {
    if (texts.length === 0) return [];
    const key = envByName(this.keyEnv)?.trim();
    if (!key) {
      // Hard, actionable failure — never includes a key value (there is none).
      throw new Error(
        `Embedding provider '${this.kind}' is configured but ${this.keyEnv} is not set. ` +
          `Export ${this.keyEnv} or set config.embeddings.provider back to 'local'.`,
      );
    }

    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += this.settings.batchSize) {
      const chunk = texts.slice(i, i + this.settings.batchSize);
      const vecs = await this.embedChunk(chunk, key, role, call.signal);
      for (const v of vecs) out.push(v.length > 0 ? l2normalize(v) : v);
    }
    return out;
  }

  private async embedChunk(
    chunk: string[],
    key: string,
    role?: EmbeddingRole,
    signal?: AbortSignal,
  ): Promise<number[][]> {
    const spec = API_PROVIDER_SPECS[this.kind];
    let resp = await this.postChunk(chunk, key, role, signal);
    // A provider refuses the whole batch for one over-long text, and would again on every run.
    if (TOO_LONG_STATUSES.has(resp.status) && chunk.some((t) => t.length > RESEND_CHARS)) {
      const cut = chunk.map((t) => t.slice(0, RESEND_CHARS).replace(HALF_PAIR_AT_END, ''));
      resp = await this.postChunk(cut, key, role, signal);
    }
    const json = await this.responseJson(resp, key, chunk.length);

    const vectors = spec.extractVectors(json);
    // A 200 with the wrong vector count (or any empty/malformed vector) is a provider contract
    // violation, not a per-item miss: throw so a reindex aborts atomically and the explicit
    // backfill surfaces it, instead of saving []-padded rows.
    if (vectors.length !== chunk.length) {
      throw new Error(
        redact(
          `${this.kind} embeddings returned ${vectors.length} vectors for ${chunk.length} inputs`,
          key,
        ),
      );
    }
    for (let i = 0; i < vectors.length; i++) {
      if (!vectors[i] || vectors[i].length === 0) {
        throw new Error(
          redact(`${this.kind} embeddings returned an empty vector at index ${i}`, key),
        );
      }
    }
    return vectors;
  }

  private async postChunk(
    chunk: string[],
    key: string,
    role?: EmbeddingRole,
    signal?: AbortSignal,
  ): Promise<Response> {
    const spec = API_PROVIDER_SPECS[this.kind];
    const url = `${this.settings.baseUrl.replace(/\/$/, '')}/${spec.path}`;
    try {
      return await fetchWithRetry(
        url,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${key}`,
          },
          body: JSON.stringify(spec.buildBody(this.model, chunk.map(redactSecretsStrict), role)),
          signal,
        },
        {
          timeoutMs: REQUEST_TIMEOUT_MS,
          // Embedding the same text twice changes nothing on the far side, so a dropped connection
          // or a stalled attempt is replayed.
          retryTransport: true,
          maxDelayMs: signal ? DEADLINE_RETRY_WAIT_CAP_MS : undefined,
        },
      );
    } catch (err) {
      const msg = errorMessage(err);
      throw new Error(redact(`embedding request to ${this.kind} failed: ${msg}`, key), {
        cause: redactedCause(err, key),
      });
    }
  }

  /** The body of an OK reply; any other status, or a body that is not JSON, throws with the key
   * cut out. */
  private async responseJson(resp: Response, key: string, inputs: number): Promise<JsonValue> {
    if (!resp.ok) {
      let detail = '';
      try {
        detail = await readCappedText(resp, ERROR_BODY_MAX_BYTES);
      } catch (err) {
        // The error thrown below already carries the status; the body is only extra detail.
        log.debug(
          `${this.kind} embeddings error body unreadable: ${errorMessage(err)}`,
          errorFields(err),
        );
      }
      throw new Error(
        redact(
          `${this.kind} embeddings HTTP ${resp.status}: ${truncateCodePointSafe(detail, ERROR_DETAIL_CHARS)}`,
          key,
        ),
      );
    }

    try {
      return await readCappedJson(
        resp,
        EMBED_REPLY_BASE_BYTES + inputs * EMBED_REPLY_BYTES_PER_INPUT,
      );
    } catch (err) {
      const msg = errorMessage(err);
      throw new Error(redact(`${this.kind} embeddings returned invalid JSON: ${msg}`, key), {
        cause: redactedCause(err instanceof Error && err.cause ? err.cause : err, key),
      });
    }
  }
}

/** A user-supplied API base URL, under the outbound rule every key-carrying endpoint shares. */
function validateBaseUrl(url: string | undefined, fallback: string): string {
  const candidate = url?.trim();
  if (!candidate) return fallback;
  parseOutboundUrl(candidate, { setting: 'config.embeddings.apiBaseUrl' });
  return candidate;
}

export interface ResolveProviderOptions {
  /** Explicit model override (mirrors resolveEmbeddingModel's explicitModel). */
  model?: string;
  /** Explicit provider override (mainly for tests). */
  provider?: EmbeddingProviderKind;
  /** The Transformers.js package a local provider loads from, with its own models; the process's
   * shared embedder when unset. */
  transformers?: LocalTransformers;
}

/** Build the active embedding provider from config (or an explicit override). A missing key
 * never throws here (it surfaces via `isAvailable()`); only an invalid config (e.g. insecure
 * apiBaseUrl) throws, deliberately loud, so hot-path callers wrap it. */
/** The provider a config selects, defaulting to the local embedder. */
export function embeddingProviderKind(cfg: EmbeddingsConfig, explicit?: string): string {
  return explicit ?? cfg.provider ?? 'local';
}

export function resolveEmbeddingProvider(
  cfg: EmbeddingsConfig,
  opts: ResolveProviderOptions = {},
): EmbeddingProvider {
  const requested = embeddingProviderKind(cfg, opts.provider);
  // An explicit embeddings.enabled=false hard-disables embedding for BOTH local and API providers;
  // for API this prevents unwanted paid off-box calls.
  const enabled = cfg.enabled !== false;

  if (requested === 'local') {
    const embedder = opts.transformers
      ? createLocalEmbedder(opts.transformers)
      : sharedLocalEmbedder;
    return new LocalEmbeddingProvider(resolveEmbeddingModel(cfg, opts.model), enabled, embedder);
  }
  if (!isApiProviderKind(requested)) {
    // Fail loud on a typo'd provider rather than silently using local (which would reindex with the
    // local model and clobber the intended identity).
    throw new Error(
      `Unknown embeddings.provider '${requested}'. Valid values: local, ` +
        `${API_PROVIDER_KINDS.filter((k) => k !== 'local').join(', ')}.`,
    );
  }

  const kind = requested;
  const spec = API_PROVIDER_SPECS[kind];
  // If no API model was chosen (config left the local default in place), fall back to the
  // provider's flagship model rather than POSTing a local model id.
  const requestedModel = (opts.model ?? cfg.model)?.trim();
  const model =
    requestedModel && requestedModel !== DEFAULT_EMBEDDING_MODEL
      ? requestedModel
      : spec.defaultModel;
  const baseUrl = validateBaseUrl(cfg.apiBaseUrl, spec.defaultBaseUrl);
  const batchSize =
    cfg.batchSize !== undefined && Number.isInteger(cfg.batchSize) && cfg.batchSize > 0
      ? cfg.batchSize
      : DEFAULT_API_BATCH_SIZE;
  return new ApiEmbeddingProvider({ kind, model, baseUrl, batchSize, enabled });
}
