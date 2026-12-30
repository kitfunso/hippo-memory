// Asks the hippo server on this machine over node:http: the first fetch of a process loads the
// whole fetch client, which costs a short command more than the server's answer does.
import { truncateCodePointSafe } from '../../base/util/code-point-cut.js';
import { isJsonObject, parseJson, type JsonValue } from '../../base/util/json.js';
import { MAX_REPLY_BYTES } from '../../base/util/limits.js';

interface LoopbackRequest {
  readonly headers?: Record<string, string>;
  /** Sent as a POST; a request without one is a GET. */
  readonly body?: string;
  /** For the whole answer, or for the rest of it after its head when `headMs` is given. */
  readonly timeoutMs: number;
  readonly headMs?: number;
  readonly maxBytes: number;
}

interface LoopbackReply {
  readonly ok: boolean;
  readonly status: number;
  /** The body, or null once it passes `maxBytes`, as the process on the port may not be hippo. */
  readonly text: string | null;
}

/** The whole answer; one that is late rejects with a TimeoutError. */
export function loopbackReply(
  url: string,
  { headers, body, timeoutMs, headMs, maxBytes }: LoopbackRequest,
): Promise<LoopbackReply> {
  let timer: NodeJS.Timeout | undefined;
  const reply = new Promise<LoopbackReply>((resolve, reject) => {
    const method = body === undefined ? 'GET' : 'POST';
    const req = process.getBuiltinModule('node:http').request(url, { method, headers });
    const giveUpAfter = (ms: number): NodeJS.Timeout =>
      setTimeout(() => {
        reject(new DOMException(`no answer within ${ms} ms`, 'TimeoutError'));
        req.destroy();
      }, ms);
    timer = giveUpAfter(headMs ?? timeoutMs);
    req.on('error', reject);
    req.on('response', (res) => {
      if (headMs !== undefined) {
        clearTimeout(timer);
        timer = giveUpAfter(timeoutMs);
      }
      const status = res.statusCode ?? 0;
      const ok = status >= 200 && status < 300;
      cappedText(res, maxBytes).then((text) => resolve({ ok, status, text }), reject);
    });
    req.end(body);
  });
  // Not at the end of the socket, which can come with neither an answer nor an error.
  return reply.finally(() => clearTimeout(timer));
}

async function cappedText(body: AsyncIterable<Buffer>, maxBytes: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of body) {
    received += chunk.length;
    if (received > maxBytes) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

interface LoopbackAsk extends Pick<LoopbackRequest, 'timeoutMs' | 'headMs'> {
  readonly key: string | undefined;
  readonly body: JsonValue;
}

/** The JSON object the server at `serverUrl` answers to a POST of `body`; throws on any other
 * answer. */
export async function askLoopback(
  serverUrl: string,
  route: string,
  { key, body, ...limits }: LoopbackAsk,
): Promise<{ [key: string]: JsonValue }> {
  const headers = {
    'content-type': 'application/json',
    ...(key && { authorization: `Bearer ${key}` }),
  };
  const { ok, status, text } = await loopbackReply(`${serverUrl}${route}`, {
    headers,
    body: JSON.stringify(body),
    ...limits,
    maxBytes: MAX_REPLY_BYTES,
  });
  if (!ok) {
    const said = truncateCodePointSafe(text ?? '', 200);
    throw new Error(`the hippo server answered ${status} to ${route}: ${said}`);
  }
  const reply = text === null ? null : parseJson(text);
  if (!isJsonObject(reply)) throw new Error(`the hippo server sent no JSON object for ${route}`);
  return reply;
}
