// Reads the hippo server on this machine over node:http: the first fetch of a process loads the
// whole fetch client, which costs a hook more than the server's answer does.
import type { IncomingMessage } from 'node:http';
import { isJsonObject, parseJson, type JsonValue } from '../../base/util/json.js';
import type { ServerInfo } from '../server/server-detect.js';
import { buildHeaders } from './client.js';

const MAX_REPLY_BYTES = 1024 * 1024;

interface LoopbackRequest {
  readonly headers?: Record<string, string>;
  /** Sent as a POST; a request without one is a GET. */
  readonly body?: string;
  readonly timeoutMs: number;
  readonly maxBytes: number;
}

/** The body of a 2xx answer as text, or null for any other answer or one past `maxBytes`. An
 * answer not whole within `timeoutMs` rejects with a TimeoutError. */
export function loopbackText(
  url: string,
  { headers, body, timeoutMs, maxBytes }: LoopbackRequest,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const method = body === undefined ? 'GET' : 'POST';
    const req = process.getBuiltinModule('node:http').request(url, { method, headers });
    const timer = setTimeout(() => {
      reject(new DOMException(`no answer within ${timeoutMs} ms`, 'TimeoutError'));
      req.destroy();
    }, timeoutMs);
    req.on('error', reject);
    req.on('close', () => clearTimeout(timer));
    req.on('response', (res) => {
      cappedText(res, maxBytes).then(resolve, reject);
    });
    req.end(body);
  });
}

async function cappedText(res: IncomingMessage, maxBytes: number): Promise<string | null> {
  const status = res.statusCode ?? 0;
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of res) {
    received += chunk.length;
    if (received > maxBytes) return null;
    chunks.push(chunk);
  }
  return status >= 200 && status < 300 ? Buffer.concat(chunks).toString('utf8') : null;
}

/** The JSON object `info`'s server answers to a POST of `body`; throws on any other answer. */
export async function askLoopback(
  info: ServerInfo,
  route: string,
  { key, body, timeoutMs }: { key: string | undefined; body: JsonValue; timeoutMs: number },
): Promise<{ [key: string]: JsonValue }> {
  const text = await loopbackText(`${info.url}${route}`, {
    headers: buildHeaders(key, true),
    body: JSON.stringify(body),
    timeoutMs,
    maxBytes: MAX_REPLY_BYTES,
  });
  const reply = text === null ? null : parseJson(text);
  if (!isJsonObject(reply)) throw new Error(`the hippo server gave no answer to ${route}`);
  return reply;
}
