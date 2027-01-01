// The prompt hook's query vector, asked of the `hippo serve` on the same store: that process holds
// the embedding model this one would spend most of the hook loading.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { EmbedderFor, EmbeddingProvider } from '../../base/ports/embedder.js';
import { PIDFILE } from '../../base/util/agent-homes.js';
import type { JsonValue } from '../../base/util/json.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { detectServer, type ServerInfo } from '../server/server-detect.js';
import { callerKey } from '../server/local-key.js';
import { askLoopback } from '../http/loopback-http.js';

// Shares of the time run so far, so a slow machine waits longer and a hung server costs little.
const HEAD_SHARE = 0.25;
const MAX_HEAD_MS = 100;
// The model takes longer over a longer text, and blocks its server, which cannot say that it still works.
const SHARE_PER_BYTE = 1 / 1000;
const MAX_ANSWER_MS = 500;

/** The server that answered this process in time, by store folder; null once one did not. */
const answered = new Map<string, ServerInfo | null>();

/** The server that just answered on `hippoRoot`, null when it did not in time, so its other asks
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
    // A server answers sooner than a load ends, so no load starts beside one.
    asking.startQuery = (text, loadBy) =>
      existsSync(join(hippoRoot, PIDFILE)) ? undefined : own.startQuery?.(text, loadBy);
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
  answered.set(hippoRoot, null);
  const ran = performance.now();
  const headMs = Math.min(MAX_HEAD_MS, Math.ceil(ran * HEAD_SHARE));
  const workMs = Math.ceil(ran * Buffer.byteLength(text) * SHARE_PER_BYTE);
  try {
    const info = await detectServer(hippoRoot, { probeMs: headMs, report: 'debug' });
    if (info === null) return null;
    const { vector } = await askLoopback(info.url, '/v1/vectors/query', {
      key: callerKey(hippoRoot),
      body: { text, weights },
      headMs: Math.max(1, Math.ceil(ran + headMs - performance.now())),
      timeoutMs: Math.min(MAX_ANSWER_MS, headMs + workMs),
    });
    answered.set(hippoRoot, info);
    return isVector(vector) ? vector : null;
  } catch (err) {
    // Debug only: this can run on every prompt, and the hook's own model gives the same vector.
    log.debug(`the hippo server gave no query vector: ${errorMessage(err)}`, errorFields(err));
    return null;
  }
}
