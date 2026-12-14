// The store is not scrubbed at write, so every path that ships memory text off the box must scrub it first.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { anthropicLlm } from '../../src/infra/anthropic-llm.js';
import { openAiChatLlm } from '../../src/infra/openai-chat-llm.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { runtimeJoin } from '../_helpers/secret-shapes.js';
import { detectSecret, redactSecretsStrict } from '../../src/base/util/secret-detect.js';
import type { SearchResult } from '../../src/base/rank/search-types.js';
import { generateDagSummary } from '../../src/domain/consolidate/dag-summary.js';
import { extractFacts } from '../../src/domain/learn/extract.js';
import { realRerankers } from '../../src/infra/rerankers/index.js';
import { createJevReranker } from '../../src/infra/rerankers/jev.js';
import { judgeOver } from '../../src/infra/judgment.js';
import { processHttp } from '../../src/infra/http.js';
import { resolveEmbeddingProvider } from '../../src/infra/embedding-provider.js';
import type { JsonValue } from '../../src/base/util/json.js';
import { loadConfig } from '../../src/host/config-file.js';
import { refineOne } from '../_helpers/refine-one.js';

const getReranker = realRerankers();

const SECRET = 'AKIA' + 'Q7'.repeat(8);
// Bearer and JWT shapes only the strict redaction catches; a path on the store redaction would leak them.
const BEARER = 'b'.repeat(24);
const JWT = `eyJ${'h'.repeat(12)}.eyJ${'p'.repeat(12)}.sig`;
const TEXT = `the deploy key is ${SECRET} for prod, header Bearer ${BEARER}, session ${JWT}`;
const ENV = ['HIPPO_LLM_RERANKER_URL', 'HIPPO_LLM_RERANKER_KEY', 'TYPESAFE_API_KEY', 'OPENAI_API_KEY'];
let bodies: string[];
let root: string;

function capture(reply: JsonValue): typeof fetch {
  return async (_url, init) => {
    bodies.push(String(init?.body));
    return new Response(JSON.stringify(reply), { status: 200 });
  };
}

function hit(content: string): SearchResult {
  return { entry: createMemory(content), score: 1, bm25: 1, cosine: 0, tokens: 10 };
}

function expectScrubbed(requests: number): void {
  expect(bodies).toHaveLength(requests);
  for (const body of bodies) {
    expect(body).not.toContain('AKIA');
    expect(body).not.toContain(BEARER);
    expect(body).not.toContain(JWT);
    expect(body).toContain('[REDACTED]');
  }
}

beforeEach(() => {
  bodies = [];
  for (const k of ENV) vi.stubEnv(k, undefined);
  root = mkdtempSync(join(tmpdir(), 'hippo-egress-'));
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

describe('secret redaction before memory text leaves the box', () => {
  it('refine scrubs the merged text, and scrubs a source before cutting it at 400 chars', async () => {
    const source = createMemory(`${'x'.repeat(390)} ${SECRET}`);
    await refineOne(TEXT, [source], {
      llm: anthropicLlm({ apiKey: 'k', fetcher: capture({ content: [{ text: 'a refined principle' }] }) }),
    });
    expectScrubbed(1);
  });

  it('dag summaries and fact extraction scrub their input', async () => {
    await generateDagSummary(TEXT, [TEXT], {
      llm: anthropicLlm({ apiKey: 'k', fetcher: capture({ content: [{ text: 'a summary line' }] }) }),
    });
    await extractFacts(TEXT, { llm: anthropicLlm({ apiKey: 'k', fetcher: capture({ content: [{ text: '[]' }] }) }) });
    expectScrubbed(2);
  });

  it('the OpenAI-compatible endpoint adapter carries the same scrub', async () => {
    const baseUrl = new URL('http://127.0.0.1:9/v1');
    const reply = (content: string) => capture({ choices: [{ message: { content } }] });
    await generateDagSummary(TEXT, [TEXT], {
      llm: openAiChatLlm({ baseUrl, model: 'm', fetcher: reply('a summary line here') }),
    });
    await extractFacts(TEXT, { llm: openAiChatLlm({ baseUrl, model: 'm', fetcher: reply('[]') }) });
    expectScrubbed(2);
  });

  it('the hosted rerankers scrub the query and every candidate', async () => {
    vi.stubEnv('HIPPO_LLM_RERANKER_URL', 'http://127.0.0.1:9');
    vi.stubGlobal('fetch', capture({ choices: [{ message: { content: '[0]' } }] }));
    await getReranker('llm')!(TEXT, [hit(TEXT)]);
    vi.stubEnv('TYPESAFE_API_KEY', 'test-' + 'k'.repeat(8));
    vi.stubGlobal('fetch', capture({ answers: { c1: { noul: 0.5 } } }));
    await createJevReranker(async () => [], processHttp)(TEXT, [hit(TEXT)]);
    expectScrubbed(2);
  });

  it('the judge scrubs every text it posts', async () => {
    vi.stubGlobal('fetch', capture({ answers: {} }));
    await judgeOver([TEXT], { apiKey: 'test-' + 'k'.repeat(8), http: processHttp });
    expectScrubbed(1);
  });

  it('an API embedder scrubs what it sends', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'test-' + 'k'.repeat(8));
    writeFileSync(join(root, 'config.json'), JSON.stringify({ embeddings: { provider: 'openai' } }));
    vi.stubGlobal('fetch', capture({ data: [{ embedding: [1, 0] }] }));
    await resolveEmbeddingProvider(loadConfig(root).embeddings).embed([TEXT], 'passage');
    expectScrubbed(1);
  });
});

const ENTRA_TAIL = 'dEfGhIjKlMnOpQrStUvWxYz0123456789';
const ENTRA = runtimeJoin('Abc8Q~', ENTRA_TAIL, 'ab');
// A digit-free key slips past the digit guard on the access-key assignment pattern.
const KEY = runtimeJoin('QkvZgFad'.repeat(5), '=');
const SIG = runtimeJoin('Zk9vYmFy'.repeat(4), '%3D');
const SSWS = runtimeJoin('00a', 'Zk9vYmFy'.repeat(5));

interface MaskRow {
  name: string;
  text: string;
  gone: string | null;
  via?: 'detect';
}

const MASK_ROWS: MaskRow[] = [
  { name: 'AZURE_CLIENT_SECRET with an Entra secret', text: `AZURE_CLIENT_SECRET=${ENTRA}`, gone: ENTRA },
  { name: 'client_secret with an Entra secret', text: `client_secret=${ENTRA}`, gone: ENTRA },
  {
    name: 'a bare Entra secret flags a stored memory',
    text: `the prod secret is ${runtimeJoin('Abc8Q~', ENTRA_TAIL, 'a')} so rotate it`,
    gone: ENTRA,
    via: 'detect',
  },
  { name: 'DATABASE_PASSWORD under 12 characters', text: 'DATABASE_PASSWORD=hunter2', gone: 'hunter2' },
  { name: 'PGPASSWORD under 12 characters', text: 'PGPASSWORD=s3cretpass psql', gone: 's3cretpass' },
  { name: 'a JSON password key', text: '{"password": "Summer2024!"}', gone: 'Summer2024!' },
  {
    name: 'an Azure storage AccountKey',
    text: `DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=${KEY}=;EndpointSuffix=core.windows.net`,
    gone: KEY,
  },
  {
    name: 'a Service Bus SharedAccessKey',
    text: `Endpoint=sb://ns/;SharedAccessKeyName=Root;SharedAccessKey=${KEY}`,
    gone: KEY,
  },
  {
    name: 'a SAS sig in a URL query',
    text: `https://acct.blob.core.windows.net/c/b?sv=2022-11-02&sig=${SIG}`,
    gone: SIG,
  },
  { name: 'an Okta SSWS header', text: `Authorization: SSWS ${SSWS}`, gone: SSWS },
  {
    name: 'a code lesson with token = estimateTokens(text) is not flagged',
    text: 'Lesson: set token = estimateTokens(text) before the budget check',
    gone: null,
    via: 'detect',
  },
  { name: 'prose about a password stays', text: 'set the password in the vault', gone: null },
];

describe('strict redaction covers Entra, Azure, Okta and short passwords', () => {
  it.each(MASK_ROWS)('$name', ({ text, gone, via }) => {
    if (via === 'detect') {
      expect(detectSecret({ content: text, tags: [] }).flagged).toBe(gone !== null);
    } else if (gone === null) {
      expect(redactSecretsStrict(text)).toBe(text);
    } else {
      const out = redactSecretsStrict(text);
      expect(out).not.toContain(gone);
      expect(out).toContain('[REDACTED]');
    }
  });
});
