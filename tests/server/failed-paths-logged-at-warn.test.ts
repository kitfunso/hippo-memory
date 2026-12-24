// Failed auth, a busy MCP store and a degraded judge reach stderr at the default (warn) threshold.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { logRequestFailure, replyFor } from '../../src/surface/server/request.js';
import { mcpErrorResponse } from '../../src/surface/mcp/protocol.js';
import { StoreBusyError } from '../../src/base/ports/store.js';
import { HttpError } from '../../src/base/errors/http-errors.js';
import { BadRequestError } from '../../src/base/errors/api-errors.js';
import { plainLine } from '../../src/base/util/log.js';
import { judgeAll } from '../../src/entry/eval-scripts.js';
import { createLocalEmbedder } from '../../src/infra/local-embedder.js';

let lines: string[];

beforeEach(() => {
  vi.stubEnv('HIPPO_LOG', undefined);
  lines = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const fakeReq = Object.assign(new IncomingMessage(new Socket()), { method: 'POST', url: '/v1/memories?x=1' });

describe('failed requests at the default threshold', () => {
  it('keeps a 404 at info, below the default threshold', () => {
    logRequestFailure(fakeReq, new HttpError(404, 'nope'), 404);
    expect(lines).toEqual([]);
  });

  it('logs a busy MCP store at warn and a typed non-500 at info, both naming the tool', () => {
    mcpErrorResponse(1, new StoreBusyError(), 'req-busy', 'tools/call hippo_recall');
    expect(lines.join('')).toMatch(/warn: mcp request \(tools\/call hippo_recall\) failed/);
    lines.length = 0;
    vi.stubEnv('HIPPO_LOG', 'info');
    mcpErrorResponse(2, new HttpError(404, 'missing'), 'req-404', 'tools/call hippo_get');
    expect(lines.join('')).toMatch(/info: mcp request \(tools\/call hippo_get\) failed.*requestId=req-404/);
  });
});

describe('a field name the caller made up, in an error text', () => {
  const name = `\u001b[2Jbo\u0007dy\u009b\n${'x'.repeat(900_000)}`;
  const text = `unknown field ${name}`;

  const CONTROL = /\p{Cc}/u;

  it.each([new HttpError(400, text), new BadRequestError(text)])(
    'goes into the reply cut, on one line, with no control character: %#',
    (err) => {
      const { status, message } = replyFor(err);
      expect(status).toBe(400);
      expect(message).toMatch(/^unknown field \[2Jbody x+\.\.\.$/);
      expect(message).not.toMatch(CONTROL);
      expect(message.length).toBeLessThan(5_000);
    },
  );

  it.each(['', 'json'])('goes into the log cut, with no control character, as format "%s"', (format) => {
    vi.stubEnv('HIPPO_LOG', 'info');
    vi.stubEnv('HIPPO_LOG_FORMAT', format);
    logRequestFailure(fakeReq, new HttpError(403, text), 403);
    logRequestFailure(fakeReq, new Error(text), 500);
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line.trimEnd()).not.toMatch(CONTROL);
      expect(line.length).toBeLessThan(20_000);
    }
  });
});

describe('a printed line', () => {
  it('keeps a tab as one space and cuts no character in half', () => {
    expect(plainLine('column\tvalue')).toBe('column value');
    const cut = plainLine(`${'x'.repeat(4095)}\u{1F600}tail`);
    expect(cut).toBe(`${'x'.repeat(4095)}...`);
  });
});

describe('judge failures', () => {
  it('warns with the status and a body snippet on a non-2xx, never the key', async () => {
    const fetcher: typeof fetch = async () => new Response('bad credentials', { status: 401 });
    const out = await judgeAll(['a durable fact about the deploy'], { apiKey: 'sk-secret-key', fetcher });
    expect(out).toEqual([null]);
    const text = lines.join('');
    expect(text).toMatch(/warn: judge: non-2xx reply .*status=401 body="bad credentials"/);
    expect(text).not.toContain('sk-secret-key');
  });

  it('warns with the error class on a transport error', async () => {
    const fetcher: typeof fetch = async () => {
      throw new TypeError('socket hang up');
    };
    await judgeAll(['a durable fact about the deploy'], { apiKey: 'k', fetcher });
    expect(lines.join('')).toMatch(/warn: judge: request failed: socket hang up.*errorClass=TypeError/);
  });
});

describe('failures that used to log at debug', () => {
  it('warns once when a judge reply is not readable, then goes quiet', async () => {
    const fetcher: typeof fetch = async () => new Response('<html>busy</html>', { status: 200 });
    await judgeAll(['a durable fact about the deploy', 'another durable fact about the deploy'], {
      apiKey: 'k',
      fetcher,
      concurrency: 1,
    });
    expect(lines.join('').match(/warn: judge: unreadable response/g)).toHaveLength(1);
  });

  it('warns once when a local embedding fails, and still answers []', async () => {
    const pipeline = async () => async (): Promise<{ data: number[] }> => {
      throw new Error('onnx runtime crashed');
    };
    const embedder = createLocalEmbedder({
      installed: () => true,
      load: async () => ({ name: 'stand-in', mod: { pipeline } }),
    });
    expect(await embedder.embed('one', 'Xenova/test-model')).toEqual([]);
    expect(await embedder.embed('two', 'Xenova/test-model')).toEqual([]);
    expect(
      lines.join('').match(/warn: local embedding with Xenova\/test-model failed: onnx runtime crashed/g),
    ).toHaveLength(1);
  });
});
