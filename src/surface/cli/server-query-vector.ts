// The prompt hook's query vector, asked of the `hippo serve` on the same store: that process holds
// the embedding model this one would spend most of the hook loading.
import type { EmbedderFor, EmbeddingProvider } from '../../base/ports/embedder.js';
import type { JsonValue } from '../../base/util/json.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { detectServer, type ServerInfo } from '../server/server-detect.js';
import { callerKey } from '../server/local-key.js';
import { askLoopback, loopbackText } from './loopback-http.js';

// A held model answers in a few milliseconds; a server later than this must not hold up the hook.
const ASK_WITHIN_MS = 100;

/** The server that gave this process a vector, by store folder; null once one gave none. */
const answered = new Map<string, ServerInfo | null>();

/** The server that just answered on `hippoRoot`, null when it gave no vector, so its other asks
 * would wait too, or undefined when this process asked for none. */
export const answeredServer = (hippoRoot: string): ServerInfo | null | undefined =>
  answered.get(hippoRoot);

/** `embedderFor`, whose local provider first asks the store's server for a query's vector and
 * loads the model itself when no server holds the same one ready. */
export function askingServerFirst(embedderFor: EmbedderFor, hippoRoot: string): EmbedderFor {
  return (embeddings, opts) => {
    const own = embedderFor(embeddings, opts);
    const asking: EmbeddingProvider = Object.create(own);
    asking.embed = async (texts, role, call) => {
      const [text] = texts;
      const asked = role === 'query' && texts.length === 1 && text !== undefined && text !== '';
      const vector = asked ? await askServer(hippoRoot, text, own.weightsStamp?.()) : null;
      return vector === null ? own.embed(texts, role, call) : [vector];
    };
    return asking;
  };
}

const isVector = (value: JsonValue): value is number[] =>
  Array.isArray(value) && value.length > 0 && value.every(Number.isFinite);

async function askServer(
  hippoRoot: string,
  text: string,
  weights: string | undefined,
): Promise<number[] | null> {
  if (weights === undefined) return null;
  const until = performance.now() + ASK_WITHIN_MS;
  try {
    const info = await detectServer(hippoRoot, {
      probeMs: ASK_WITHIN_MS,
      read: (url, timeoutMs, maxBytes) => loopbackText(url, { timeoutMs, maxBytes }),
    });
    if (info === null) return null;
    const { vector } = await askLoopback(info, '/v1/vectors/query', {
      key: callerKey(hippoRoot),
      body: { text, weights },
      timeoutMs: Math.max(1, Math.ceil(until - performance.now())),
    });
    const got = isVector(vector) ? vector : null;
    answered.set(hippoRoot, got === null ? null : info);
    return got;
  } catch (err) {
    answered.set(hippoRoot, null);
    // Debug only: this can run on every prompt, and the hook's own model gives the same vector.
    log.debug(`the hippo server gave no query vector: ${errorMessage(err)}`, errorFields(err));
    return null;
  }
}
