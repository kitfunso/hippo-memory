// The Anthropic Messages adapter behind the Llm port: one user prompt in, the reply text or a typed
// failure out.

import { truncateCodePointSafe } from '../base/util/code-point-cut.js';
import { DEFAULT_CONFIG } from '../base/config/config.js';
import type { Llm, LlmReply, LlmRequest, LlmUsage } from '../base/ports/llm.js';
import { envLlmTimeoutMs } from '../base/util/env.js';

import { fetchWithRetry, isRetryableStatus, llmTimeoutMs, llmTotalMs } from './http-retry.js';
import { errorFields, errorMessage, log } from '../base/util/log.js';
import { readCappedJson, readCappedText } from '../base/util/capped-json.js';
import { MAX_REPLY_BYTES } from '../base/util/limits.js';
import { type JsonValue, isJsonObject, isJsonString } from '../base/util/json.js';
import { redactSecretsStrict } from '../base/util/secret-detect.js';

const MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
const API_VERSION = '2023-06-01';
// Thinking spends from the same cap as the reply, so a caller's reply budget alone can cut the answer.
const MIN_MAX_TOKENS = 4096;
// The error body names the cause (bad key, no credit, unknown model) in its first line or two.
const ERROR_SNIPPET_CHARS = 256;
const UTF8_MAX_BYTES_PER_CHAR = 4;

/** The first text block's text, trimmed; empty when the reply has no such block. A thinking
 * model puts its thinking block first. */
function firstText(reply: { [key: string]: JsonValue }): string {
  const blocks = Array.isArray(reply.content) ? reply.content : [];
  const first = blocks.find((block) => isJsonObject(block) && isJsonString(block.text));
  const text = isJsonObject(first) ? first.text : undefined;
  return isJsonString(text) ? text.trim() : '';
}

/** The reply's text or why there is none; half a summary must never be stored as a whole one. */
function replyOf(data: { [key: string]: JsonValue }): LlmReply {
  if (data.stop_reason === 'max_tokens') {
    const message = 'the reply was cut at the token limit';
    return { ok: false, failure: { kind: 'unreadable', message } };
  }
  const text = firstText(data);
  return text === '' ? { ok: false, failure: { kind: 'empty' } } : { ok: true, text };
}

/** The reply's billed tokens, or undefined when its usage block is missing or malformed. */
function usageOf(reply: { [key: string]: JsonValue }): LlmUsage | undefined {
  const usage = reply.usage;
  if (!isJsonObject(usage)) return undefined;
  const { input_tokens: inputTokens, output_tokens: outputTokens } = usage;
  if (!Number.isInteger(inputTokens) || !Number.isInteger(outputTokens)) return undefined;
  return { inputTokens: Number(inputTokens), outputTokens: Number(outputTokens) };
}

export interface AnthropicConnection {
  readonly apiKey: string;
  /** Injected for tests; defaults to the real fetch. */
  readonly fetcher?: typeof fetch;
}

/** An Llm that calls the Anthropic Messages API with `apiKey`. */
export function anthropicLlm(connection: AnthropicConnection): Llm {
  return { send: (request) => sendMessage(connection, request) };
}

/**
 * The start of a failed reply's body, on one line with any key-shaped text masked; empty when the
 * body cannot be read.
 */
async function errorSnippet(res: Response): Promise<string> {
  // The status is the failure reported; a body that cannot be read only costs its snippet.
  const body = await readCappedText(res, ERROR_SNIPPET_CHARS * UTF8_MAX_BYTES_PER_CHAR).catch(
    (err: Error) => {
      log.warn(
        `anthropic: could not read the error body of a ${res.status} reply`,
        errorFields(err),
      );
      return '';
    },
  );
  // Masked before the cut, so a key that straddles the cut is never left half shown.
  return truncateCodePointSafe(
    redactSecretsStrict(body.replace(/\s+/g, ' ').trim()),
    ERROR_SNIPPET_CHARS,
  );
}

/** The reply's first text block, trimmed; a reply with no text or a cut one is a failure. Never
 * throws. */
async function sendMessage(connection: AnthropicConnection, req: LlmRequest): Promise<LlmReply> {
  let headers: Headers;
  // fetch's header error quotes the value, so the key; only a fixed text leaves.
  try {
    headers = new Headers({
      'content-type': 'application/json',
      'x-api-key': connection.apiKey,
      'anthropic-version': API_VERSION,
    });
  } catch {
    return {
      ok: false,
      failure: {
        kind: 'config',
        message: 'ANTHROPIC_API_KEY has characters a header cannot carry',
      },
    };
  }
  const timeoutMs = llmTimeoutMs(envLlmTimeoutMs());
  let res: Response;
  try {
    res = await postMessage(connection, headers, req, timeoutMs);
  } catch (err) {
    return { ok: false, failure: { kind: 'request', message: errorMessage(err), cause: err } };
  }
  if (!res.ok) {
    return {
      ok: false,
      failure: { kind: 'http', status: res.status, detail: await errorSnippet(res) },
    };
  }

  try {
    const data = await readCappedJson(res, MAX_REPLY_BYTES);
    if (!isJsonObject(data)) {
      return {
        ok: false,
        failure: { kind: 'unreadable', message: 'the reply is not a JSON object' },
      };
    }
    const reply = replyOf(data);
    const usage = usageOf(data);
    return usage === undefined ? reply : { ...reply, usage };
  } catch (err) {
    // readCappedJson's messages are fixed text, so none of them quotes the reply.
    return { ok: false, failure: { kind: 'unreadable', message: errorMessage(err) } };
  }
}

function postMessage(
  connection: AnthropicConnection,
  headers: Headers,
  req: LlmRequest,
  timeoutMs: number,
): Promise<Response> {
  return fetchWithRetry(
    MESSAGES_URL,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: req.model ?? DEFAULT_CONFIG.extraction.model,
        max_tokens: Math.max(req.maxTokens, MIN_MAX_TOKENS),
        messages: [{ role: 'user', content: req.prompt }],
      }),
      signal: req.signal,
    },
    // A message call stores nothing on the far side, so an overloaded 529 is replayed as a 429 is.
    {
      timeoutMs,
      totalMs: llmTotalMs(timeoutMs),
      retryTransport: true,
      retryOn: (r) => isRetryableStatus(r.status),
      fetchFn: connection.fetcher ?? fetch,
    },
  );
}
