import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveEmbeddingProvider } from '../../src/infra/embedding-provider.js';
import {
  embeddingModelRequiresReindex,
  saveStoredEmbeddingModel,
} from '../../src/store/sqlite/vectors/vector-index.js';
import * as modelThread from '../../src/infra/model-thread.js';
import { loadConfig } from '../../src/host/config-file.js';
import { saveEmbeddingIndex } from '../_helpers/root-forms.js';
import { handlesOf } from '../_helpers/env-global-opens.js';
import { both, forAll, int } from '../_helpers/property.js';

interface EmbeddingsConfig {
  provider?: string;
  model?: string;
  enabled?: boolean;
  batchSize?: number;
  apiBaseUrl?: string;
}

function mkRoot(embeddings: EmbeddingsConfig): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-provider-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ embeddings }), 'utf8');
  return dir;
}

// A real Response satisfies fetch's return type directly, so no assertion is
// needed to hand it back through a mocked `fetch`.
function jsonResponse<T>(data: T, status = 200): Response {
  return new Response(JSON.stringify(data), { status });
}

function errorResponse(status: number, body: string): Response {
  return new Response(body, { status });
}

/** Shape of the JSON request body posted to an embeddings API, as far as
 * these tests inspect it. */
interface EmbedRequestBody {
  input_type?: string;
}

function l2norm(v: number[]): number {
  return Math.sqrt(v.reduce((s, x) => s + x * x, 0));
}

const ENV_KEYS = ['OPENAI_API_KEY', 'VOYAGE_API_KEY', 'COHERE_API_KEY'];

describe('EmbeddingProvider', () => {
  beforeEach(() => {
    // Embedding-API hosts are egress-blocked in the build sandbox, so every test
    // here uses a mocked fetch; a real integration test is Workstream C.
    for (const k of ENV_KEYS) vi.stubEnv(k, undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('identity', () => {
    it('local provider id is the bare model (back-compat with stored embedding_model)', () => {
      const root = mkRoot({ provider: 'local', model: 'Xenova/all-MiniLM-L6-v2' });
      expect(resolveEmbeddingProvider(loadConfig(root).embeddings).id).toBe('Xenova/all-MiniLM-L6-v2');
      expect(resolveEmbeddingProvider(loadConfig(root).embeddings).kind).toBe('local');
    });

    it('api provider id is `${kind}:${model}`', () => {
      const root = mkRoot({ provider: 'openai', model: 'text-embedding-3-large' });
      expect(resolveEmbeddingProvider(loadConfig(root).embeddings).id).toBe('openai:text-embedding-3-large');
    });

    it('defaults to the local provider when none is configured', () => {
      const root = mkRoot({ model: 'Xenova/all-MiniLM-L6-v2' });
      expect(resolveEmbeddingProvider(loadConfig(root).embeddings).kind).toBe('local');
    });

    it('uses the provider flagship model when an api provider is set but no model', () => {
      const root = mkRoot({ provider: 'openai' });
      const p = resolveEmbeddingProvider(loadConfig(root).embeddings);
      expect(p.model).toBe('text-embedding-3-large');
      expect(p.id).toBe('openai:text-embedding-3-large');
    });
  });

  describe('upgrade reindex contract (embed-text format #t2)', () => {
    // Contract change (docs/plans/2026-07-09-recall-determinism.md T1): a
    // pre-#t2 store's vectors were computed over path-contaminated text, so
    // the upgrade DOES force exactly one reindex — the historical
    // "no forced reindex on upgrade" guarantee is deliberately retired.
    it('a legacy MiniLM index is stale exactly once, then stable after reindex', () => {
      const root = mkRoot({ provider: 'local', model: 'Xenova/all-MiniLM-L6-v2' });
      // Legacy store: index present, model defaults to MiniLM (the historical default).
      saveEmbeddingIndex(root, { mem_legacy: [0.1, 0.2, 0.3] });
      const identity = resolveEmbeddingProvider(loadConfig(root).embeddings).id;
      expect(embeddingModelRequiresReindex(handlesOf(root).on, identity)).toBe(true);
      // The reindex path persists the versioned identity; after that the
      // same provider id compares clean (no reindex loop).
      saveStoredEmbeddingModel(handlesOf(root).on, identity);
      expect(embeddingModelRequiresReindex(handlesOf(root).on, identity)).toBe(false);
    });

    it('switching to an api provider flips the identity and triggers a reindex', () => {
      const root = mkRoot({ provider: 'openai', model: 'text-embedding-3-large' });
      saveEmbeddingIndex(root, { mem_legacy: [0.1, 0.2, 0.3] });
      const identity = resolveEmbeddingProvider(loadConfig(root).embeddings).id;
      expect(embeddingModelRequiresReindex(handlesOf(root).on, identity)).toBe(true);
    });
  });

  describe('availability + missing key', () => {
    it('resolveEmbeddingProvider never throws for a missing key', () => {
      const root = mkRoot({ provider: 'openai', model: 'text-embedding-3-large' });
      expect(() => resolveEmbeddingProvider(loadConfig(root).embeddings)).not.toThrow();
      expect(resolveEmbeddingProvider(loadConfig(root).embeddings).isAvailable()).toBe(false);
    });

    it('embed() throws a clear, key-naming error when the key is missing', async () => {
      const root = mkRoot({ provider: 'openai', model: 'text-embedding-3-large' });
      await expect(resolveEmbeddingProvider(loadConfig(root).embeddings).embed(['hi'], 'passage')).rejects.toThrow(
        /OPENAI_API_KEY/,
      );
    });

    it('is available once the key is present', () => {
      vi.stubEnv('OPENAI_API_KEY', 'sk-test');
      const root = mkRoot({ provider: 'openai', model: 'text-embedding-3-large' });
      expect(resolveEmbeddingProvider(loadConfig(root).embeddings).isAvailable()).toBe(true);
    });

    it('throws on an unknown provider value (no silent local fallback)', () => {
      const root = mkRoot({ provider: 'opneai', model: 'text-embedding-3-large' });
      expect(() => resolveEmbeddingProvider(loadConfig(root).embeddings)).toThrow(/Unknown embeddings.provider/);
    });

    it('honors embeddings.enabled=false even when the api key is present (no paid calls)', () => {
      vi.stubEnv('OPENAI_API_KEY', 'sk-test');
      const root = mkRoot({ provider: 'openai', model: 'text-embedding-3-large', enabled: false });
      expect(resolveEmbeddingProvider(loadConfig(root).embeddings).isAvailable()).toBe(false);
    });
  });

  describe('request contract + normalization (openai)', () => {
    it('posts to /embeddings with bearer auth and a batched body, and L2-normalizes the result', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'sk-secret-123');
      const root = mkRoot({ provider: 'openai', model: 'text-embedding-3-large' });
      const fetchMock = vi.fn(async (_url: string, _init: { headers: Record<string, string>; body: string }) =>
        jsonResponse({ data: [{ embedding: [3, 0, 4] }, { embedding: [0, 6, 8] }] }),
      );
      vi.stubGlobal('fetch', fetchMock);

      const vecs = await resolveEmbeddingProvider(loadConfig(root).embeddings).embed(['a', 'b'], 'passage');

      expect(fetchMock).toHaveBeenCalledTimes(1);
      // Typing fetchMock's own params above gives `.mock.calls[0]` this exact
      // tuple shape already, so no assertion is needed to read it.
      const [url, init] = fetchMock.mock.calls[0];
      expect(String(url)).toMatch(/\/embeddings$/);
      expect(init.headers.authorization).toBe('Bearer sk-secret-123');
      // SAFETY: body is the JSON.stringify'd request this test's own
      // fetchMock captured; shape is the OpenAI embeddings request contract
      // exercised by resolveEmbeddingProvider(loadConfig(root).embeddings).embed() above.
      const body = JSON.parse(init.body) as { model: string; input: string[] };
      expect(body.model).toBe('text-embedding-3-large');
      expect(body.input).toEqual(['a', 'b']);
      // [3,0,4] -> /5 ; [0,6,8] -> /10
      expect(l2norm(vecs[0])).toBeCloseTo(1, 6);
      expect(l2norm(vecs[1])).toBeCloseTo(1, 6);
      expect(vecs[0][0]).toBeCloseTo(0.6, 6);
    });

    it('chunks requests by batchSize', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'sk-test');
      const root = mkRoot({ provider: 'openai', model: 'm', batchSize: 1 });
      const fetchMock = vi.fn(async () => jsonResponse({ data: [{ embedding: [1, 0] }] }));
      vi.stubGlobal('fetch', fetchMock);

      await resolveEmbeddingProvider(loadConfig(root).embeddings).embed(['a', 'b', 'c'], 'passage');
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('ignores a fractional batchSize and falls back to the default (no chunk explosion)', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'sk-test');
      const root = mkRoot({ provider: 'openai', model: 'm', batchSize: 0.5 });
      const fetchMock = vi.fn(async () =>
        jsonResponse({ data: [{ embedding: [1, 0] }, { embedding: [1, 0] }, { embedding: [1, 0] }] }),
      );
      vi.stubGlobal('fetch', fetchMock);

      await resolveEmbeddingProvider(loadConfig(root).embeddings).embed(['a', 'b', 'c'], 'passage');
      // 0.5 is rejected -> default batch (64) -> one request for all 3 inputs.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('role -> input_type mapping', () => {
    it('voyage maps query/passage to query/document', async () => {
      vi.stubEnv('VOYAGE_API_KEY', 'k');
      const root = mkRoot({ provider: 'voyage', model: 'voyage-3' });
      const bodies: EmbedRequestBody[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init: { body: string }) => {
          bodies.push(JSON.parse(init.body));
          return jsonResponse({ data: [{ embedding: [1] }] });
        }),
      );
      const p = resolveEmbeddingProvider(loadConfig(root).embeddings);
      await p.embed(['x'], 'query');
      await p.embed(['x'], 'passage');
      expect(bodies[0].input_type).toBe('query');
      expect(bodies[1].input_type).toBe('document');
    });

    it('cohere maps query/passage to search_query/search_document and posts to /embed', async () => {
      vi.stubEnv('COHERE_API_KEY', 'k');
      const root = mkRoot({ provider: 'cohere', model: 'embed-v4.0' });
      const bodies: EmbedRequestBody[] = [];
      const urls: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init: { body: string }) => {
          urls.push(String(url));
          bodies.push(JSON.parse(init.body));
          return jsonResponse({ embeddings: { float: [[1]] } });
        }),
      );
      const p = resolveEmbeddingProvider(loadConfig(root).embeddings);
      await p.embed(['x'], 'query');
      await p.embed(['x'], 'passage');
      // Cohere v2 serves embeddings at /v2/embed, not /embeddings.
      expect(urls[0]).toMatch(/\/embed$/);
      expect(bodies[0].input_type).toBe('search_query');
      expect(bodies[1].input_type).toBe('search_document');
    });

    it('openai sends no input_type', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'k');
      const root = mkRoot({ provider: 'openai', model: 'm' });
      let body: EmbedRequestBody = {};
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init: { body: string }) => {
          body = JSON.parse(init.body);
          return jsonResponse({ data: [{ embedding: [1] }] });
        }),
      );
      await resolveEmbeddingProvider(loadConfig(root).embeddings).embed(['x'], 'query');
      expect(body.input_type).toBeUndefined();
    });
  });

  describe('key redaction + hard-failure semantics', () => {
    it('never leaks the key in an error when the API echoes it back', async () => {
      const key = 'sk-supersecret-DEADBEEF';
      vi.stubEnv('OPENAI_API_KEY', key);
      const root = mkRoot({ provider: 'openai', model: 'm' });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => errorResponse(401, `Invalid key ${key} for org`)),
      );

      const err: unknown = await resolveEmbeddingProvider(loadConfig(root).embeddings)
        .embed(['x'])
        .catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      if (!(err instanceof Error)) throw new Error('expected embed() to reject with an Error');
      expect(err.message).not.toContain(key);
    });

    it('throws on a non-2xx response (so a reindex aborts atomically)', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'k');
      const root = mkRoot({ provider: 'openai', model: 'm' });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => errorResponse(500, 'server error')),
      );
      await expect(resolveEmbeddingProvider(loadConfig(root).embeddings).embed(['x'])).rejects.toThrow(/500/);
    });

    it('throws when a 200 returns fewer vectors than inputs (contract violation, not silent misses)', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'sk-test');
      const root = mkRoot({ provider: 'openai', model: 'm' });
      // 200 OK but only one vector for two inputs.
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => jsonResponse({ data: [{ embedding: [1, 0] }] })),
      );
      await expect(resolveEmbeddingProvider(loadConfig(root).embeddings).embed(['a', 'b'], 'passage')).rejects.toThrow(
        /vectors for/,
      );
    });
  });

  describe('apiBaseUrl validation (https only, localhost exempt)', () => {
    it('rejects a plaintext http base url', () => {
      const root = mkRoot({ provider: 'openai', model: 'm', apiBaseUrl: 'http://evil.example.com/v1' });
      expect(() => resolveEmbeddingProvider(loadConfig(root).embeddings)).toThrow(/https/i);
    });

    it.each([
      ['accepts an https base url', 'https://proxy.example.com/v1'],
      ['allows http for localhost', 'http://localhost:1234/v1'],
    ] as const)('%s', (_title, apiBaseUrl) => {
      const root = mkRoot({ provider: 'openai', model: 'm', apiBaseUrl });
      expect(resolveEmbeddingProvider(loadConfig(root).embeddings).id).toBe('openai:m');
    });
  });

  describe('an API embed under a budget', () => {
    it('ends at once when its signal aborts, however many batches it has and however long the API holds the reply', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'sk-test');
      await forAll(189, 4, both(int(1, 5), int(1, 3)), async ([count, batchSize]) => {
        const root = mkRoot({ provider: 'openai', model: 'm', batchSize });
        let over = false;
        vi.stubGlobal('fetch', (_url: string, init: { signal: AbortSignal }) =>
          over
            ? Promise.resolve(errorResponse(400, 'the test is over'))
            : new Promise<Response>((_resolve, reject) => {
                init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
              }),
        );
        const budget = new AbortController();
        const texts = Array.from({ length: count }, (_, i) => `query ${i}`);
        const embedding = resolveEmbeddingProvider(loadConfig(root).embeddings)
          .embed(texts, 'query', { signal: budget.signal })
          .then(
            () => 'answered',
            () => 'ended',
          );
        setTimeout(() => budget.abort(new Error('the recall budget ran out')), 10);
        const outcome = await Promise.race([embedding, new Promise((resolve) => setTimeout(resolve, 400, 'held'))]);
        over = true;
        expect(outcome === 'ended' ? 'ended with its budget' : 'outlived its budget').toBe('ended with its budget');
      });
    });
  });

  describe('an API embed over the provider input limit', () => {
    it('a text over the limit is embedded by its start and does not block the texts beside it', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'test-key-not-secret');
      const sent: string[][] = [];
      vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
        // SAFETY: the provider posts OpenAI's documented body.
        const { input } = JSON.parse(init.body) as { input: string[] };
        sent.push(input);
        if (input.some((text) => text.length > 30_000)) return errorResponse(400, 'input is too long');
        return jsonResponse({ data: input.map(() => ({ embedding: [3, 4] })) });
      });
      const provider = resolveEmbeddingProvider(loadConfig(mkRoot({ provider: 'openai', model: 'm' })).embeddings);
      const log = 'the cache was cold again. '.repeat(2_000);
      expect(await provider.embed(['a short note', log])).toHaveLength(2);
      expect(sent).toHaveLength(2);
      expect(sent[1][0]).toBe('a short note');
      expect(log.startsWith(sent[1][1])).toBe(true);
    });

    it('a refusal that no long text explains is not sent twice', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'test-key-not-secret');
      const fetchMock = vi.fn(async () => errorResponse(400, 'unknown model'));
      vi.stubGlobal('fetch', fetchMock);
      const provider = resolveEmbeddingProvider(loadConfig(mkRoot({ provider: 'openai', model: 'm' })).embeddings);
      await expect(provider.embed(['a short note'])).rejects.toThrow(/HTTP 400/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('an API embed reply', () => {
    it('refuses a reply past its size cap and takes one under it, for any number of inputs', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'sk-test');
      const root = mkRoot({ provider: 'openai', model: 'm' });
      await forAll(195, 4, int(1, 3), async (count) => {
        const cap = 64 * 1024 + count * 512 * 1024;
        const head = JSON.stringify({ data: Array.from({ length: count }, () => ({ embedding: [3, 4] })) }).slice(
          0,
          -1,
        );
        const reply = (bytes: number): string => `${head},"pad":"${'x'.repeat(bytes - head.length - 10)}"}`;
        const replies = [reply(cap + 1024), reply(cap - 1024)];
        vi.stubGlobal('fetch', async () => new Response(replies.shift() ?? ''));
        const provider = resolveEmbeddingProvider(loadConfig(root).embeddings);
        const texts = Array.from({ length: count }, (_, i) => `passage ${i}`);
        const take = (): Promise<string> =>
          provider.embed(texts, 'passage').then(
            () => 'took',
            () => 'refused',
          );
        const oversized = await take();
        const fitting = await take();
        expect(`${oversized}/${fitting}`).toBe('refused/took');
      });
    });
  });
});

describe('the early query vector', () => {
  it.each([
    ['the default local model', { provider: 'local' }, true],
    ['another local model', { provider: 'local', model: 'Xenova/bge-small-en-v1.5' }, false],
  ])('of %s comes from the thread only if the thread runs that model', (_name, embeddings, started) => {
    const early = { take: async () => [1] };
    const start = vi.spyOn(modelThread, 'startOnThread').mockReturnValue(early);
    const { embeddings: config } = loadConfig(mkRoot(embeddings));
    expect(resolveEmbeddingProvider(config).startQuery?.('text', 7)).toBe(started ? early : undefined);
    expect(start.mock.calls).toEqual(started ? [['text', 7]] : []);
  });
});
