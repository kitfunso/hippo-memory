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
import { buildRulePage } from '../../src/domain/rule-page/build.js';
import type { Llm } from '../../src/base/ports/llm.js';
import { closeOldNotes } from '../../src/api/sleep/close-old.js';
import { sortNewPairs } from '../../src/api/sleep/sort-pairs.js';
import { Layer } from '../../src/base/memory/entry.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';

const getReranker = realRerankers();

const SECRET = 'AKIA' + 'Q7'.repeat(8);
// Bearer and JWT shapes only the strict redaction catches; a path on the store redaction would leak them.
const BEARER = 'b'.repeat(24);
const JWT = `eyJ${'h'.repeat(12)}.eyJ${'p'.repeat(12)}.sig`;
const TEXT = `the deploy key is ${SECRET} for prod, header Bearer ${BEARER}, session ${JWT}`;
// Keys as people type them, which only the wider redaction catches.
const TYPED = runtimeJoin('q8Zt4LmP0vXc', '2Rk9Yw7B');
const TYPED_KEYS = `API key: \`${TYPED}\` and --token ${TYPED}`;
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

  it("a summary prompt holds a fact's dollar signs as they were saved", async () => {
    const facts = ['the lock file holds $$ of the shell', "split on $'\\n' and replace with $& in the script"];
    await generateDagSummary('shell $& facts', facts, {
      llm: anthropicLlm({ apiKey: 'k', fetcher: capture({ content: [{ text: 'a summary line' }] }) }),
    });
    // SAFETY: the Anthropic request body the client just built holds its messages.
    const { messages } = JSON.parse(bodies[0]) as { messages: { content: string }[] };
    for (const text of [...facts, 'shell $& facts']) expect(messages[0].content).toContain(text);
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

  it('the rule page build masks a key in each request it sends', async () => {
    const replies = [
      `[{"rule": "Ask first.", "applies": "always", "quote": "always ask first"}]`,
      '[]',
      '[{"notes": [1], "drop": "one job"}]',
    ];
    const llm: Llm = {
      send: async ({ prompt }) => {
        bodies.push(prompt);
        return { ok: true, text: replies[bodies.length - 1] };
      },
    };
    const at = '2026-01-02T00:00:00.000Z';
    const key = 'q7'.repeat(16);
    const marked = `${TEXT}, API key: \`${key}\``;
    await buildRulePage({
      // A dropped line comes from the file, so only the mask at the send covers it.
      page: { version: 1, readTo: null, nextId: 1, notes: [], page: null, dropped: [{ text: marked, at }] },
      messages: [{ at, session: 'abcdef12', project: null, text: `always ask first. ${TEXT}` }],
      read: llm,
      join: llm,
      save: () => {},
      say: () => {},
      now: at,
    });
    expect(bodies.join('\n')).not.toContain(key);
    expectScrubbed(3);
  });

  it('the old-note question masks each note alone, also a key behind Markdown marks', async () => {
    const dir = makeRoot('egress-close');
    const key = 'MIIEv' + 'Q7'.repeat(20);
    const block = `${runtimeJoin('-----BEGIN ', 'PRIVATE KEY-----')}\n${key}`;
    // Only the wide mask reads a value through Markdown marks.
    const hex = runtimeJoin('4f9a8b7c6d5e4f3a', '2b1c0d9e8f7a6b5c');
    const marked = `**API key:** ${hex}`;
    const save = (id: string, content: string, created: string): void => {
      const note = createMemory(content, { layer: Layer.Semantic });
      writeEntry(dir, { ...note, id, created, validFrom: created });
    };
    save('mem_old', `The billing standup is in room Aspen, ${marked}, ${TEXT}\n${block}`, '2026-01-01T09:00:00.000Z');
    save('mem_new', `The billing standup moved to room Birch, ${marked}.`, '2026-01-02T09:00:00.000Z');
    const llm: Llm = {
      send: async ({ prompt }) => {
        bodies.push(prompt);
        return { ok: true, text: '1: none' };
      },
    };
    const ctx = apiCtx(dir);

    await closeOldNotes({ ...ctx, infra: { ...ctx.infra, llm } }, {});

    expectScrubbed(1);
    expect(bodies[0]).not.toContain(key);
    expect(bodies[0]).not.toContain(hex);
    expect(bodies[0]).toContain('moved to room Birch');
  });

  it('the pair sorting question masks each note alone, so an open key block hides no later note', async () => {
    const dir = makeRoot('egress-pairs');
    const key = 'MIIEv' + 'Q7'.repeat(20);
    const block = `${runtimeJoin('-----BEGIN ', 'PRIVATE KEY-----')}\n${key}`;
    const save = (id: string, content: string, created: string): void => {
      const note = createMemory(content, { layer: Layer.Semantic });
      writeEntry(dir, { ...note, id, created, validFrom: created });
    };
    save(
      'mem_old',
      `The billing standup is in room Aspen, ${TEXT} ${TYPED_KEYS}\n${block}`,
      '2026-01-01T09:00:00.000Z',
    );
    save('mem_new', 'The billing standup moved to room Birch.', '2026-01-02T09:00:00.000Z');
    const llm: Llm = {
      send: async ({ prompt }) => {
        bodies.push(prompt);
        return { ok: true, text: '1: SAME' };
      },
    };
    const ctx = apiCtx(dir);
    const result = { active: 0, removed: 0, mergedEpisodic: 0, newSemantic: 0, dryRun: false };

    await sortNewPairs({ ...ctx, infra: { ...ctx.infra, llm } }, result);

    expectScrubbed(1);
    expect(bodies[0]).not.toContain(TYPED);
    expect(bodies[0]).not.toContain(key);
    expect(bodies[0]).toContain('moved to room Birch.');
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
const ENTRA = runtimeJoin('Abc8Q~', ENTRA_TAIL, 'a');
// A digit-free key slips past the digit guard on the access-key assignment pattern.
const KEY = runtimeJoin('QkvZgFad'.repeat(5), '=');
const STORAGE_KEY = runtimeJoin('Qkv8gFad'.repeat(10), 'QkvZgF==');
const SIG = runtimeJoin('Zk9vYmFy'.repeat(4), '%3D');
const SSWS = runtimeJoin('00a', 'Zk9vYmFy'.repeat(5));

interface MaskRow {
  name: string;
  text: string;
  gone: string | null;
  exact?: string;
  via?: 'detect';
}

const MASK_ROWS: MaskRow[] = [
  { name: 'AZURE_CLIENT_SECRET with an Entra secret', text: `AZURE_CLIENT_SECRET=${ENTRA}`, gone: ENTRA },
  { name: 'client_secret with an Entra secret', text: `client_secret=${ENTRA}`, gone: ENTRA },
  { name: 'a bare Entra secret', text: `the prod secret is ${ENTRA} so rotate it`, gone: ENTRA },
  {
    name: 'a bare Entra secret flags a stored memory',
    text: `the prod secret is ${ENTRA} so rotate it`,
    gone: ENTRA,
    via: 'detect',
  },
  {
    name: 'an Azure storage AccountKey',
    text: `DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=${KEY}=;EndpointSuffix=core.windows.net`,
    gone: KEY,
  },
  { name: 'AZURE_STORAGE_KEY in an export', text: `export AZURE_STORAGE_KEY=${STORAGE_KEY}`, gone: STORAGE_KEY },
  { name: 'AZURE_STORAGE_ACCOUNT_KEY', text: `AZURE_STORAGE_ACCOUNT_KEY=${STORAGE_KEY}`, gone: STORAGE_KEY },
  { name: 'a JSON accountKey', text: `{"accountKey": "${STORAGE_KEY}"}`, gone: STORAGE_KEY },
  {
    name: 'AZURE_STORAGE_KEY flags a stored memory',
    text: `export AZURE_STORAGE_KEY=${STORAGE_KEY}`,
    gone: STORAGE_KEY,
    via: 'detect',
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
    name: 'an SSWS token in compact JSON keeps the fields after it',
    text: `{"Authorization":"SSWS ${SSWS}","Accept":"application/json","x":"keep me"}`,
    gone: SSWS,
    exact: '{"Authorization":"[REDACTED]","Accept":"application/json","x":"keep me"}',
  },
  {
    name: 'a code lesson with token = estimateTokens(text) is not flagged',
    text: 'Lesson: set token = estimateTokens(text) before the budget check',
    gone: null,
    via: 'detect',
  },
  {
    name: 'a storage_key constant is not flagged',
    text: "const STORAGE_KEY = 'app_state_v1'",
    gone: null,
    via: 'detect',
  },
];

const KEEP_TEXTS: readonly string[] = [
  'token = estimateTokens(text)',
  'set token: claude-3.5-sonnet in the config',
  'private_key: ~/.ssh/id_ed25519',
  'token=auth.example.com/v1',
  'SharedAccessKeyName=Root',
  'the sig= parameter',
  'append ?sv=2022-11-02&sig=<signature> to the URL',
  'Okta uses Authorization: SSWS {api_token} headers',
  "export const storageKey = 'dashboard-layout-v3'",
  "const THEME_STORAGE_KEY = 'theme-preference-v2'",
  'Lesson: set storage_key = "uploads/2024/avatars" before the upload',
  "persist(store, { storageKey: 'hippo-settings-v2' })",
  "blob = bucket.blob(storage_key='images/user_123/profile')",
  `accountKey: '${runtimeJoin('acct_', '1234567890')}'`,
];

const ROWS: MaskRow[] = [...MASK_ROWS, ...KEEP_TEXTS.map((text) => ({ name: `keeps: ${text}`, text, gone: null }))];

describe('strict redaction covers Entra, Azure and Okta secrets, and keeps code', () => {
  it.each(ROWS)('$name', ({ text, gone, exact, via }) => {
    if (via === 'detect') {
      expect(detectSecret({ content: text, tags: [] }).flagged).toBe(gone !== null);
    } else if (gone === null) {
      expect(redactSecretsStrict(text)).toBe(text);
    } else if (exact !== undefined) {
      expect(redactSecretsStrict(text)).toBe(exact);
    } else {
      const out = redactSecretsStrict(text);
      expect(out).not.toContain(gone);
      expect(out).toContain('[REDACTED]');
    }
  });
});
