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
const ENTRA = runtimeJoin('Abc8Q~', ENTRA_TAIL, 'a');
// A digit-free key slips past the digit guard on the access-key assignment pattern.
const KEY = runtimeJoin('QkvZgFad'.repeat(5), '=');
const STORAGE_KEY = runtimeJoin('Qkv8gFad'.repeat(10), 'QkvZgF==');
const SIG = runtimeJoin('Zk9vYmFy'.repeat(4), '%3D');
const SSWS = runtimeJoin('00a', 'Zk9vYmFy'.repeat(5));
const ODBC_PWD = runtimeJoin('MyStr0ng', 'P4ssw0rd');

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
  { name: 'DATABASE_PASSWORD under 12 characters', text: 'DATABASE_PASSWORD=hunter2', gone: 'hunter2' },
  { name: 'PGPASSWORD under 12 characters', text: 'PGPASSWORD=s3cretpass psql', gone: 's3cretpass' },
  { name: 'a quoted PGPASSWORD', text: "export PGPASSWORD='s3cret!'", gone: 's3cret!' },
  { name: 'a DB_PASS env value', text: 'DB_PASS=hunter2', gone: 'hunter2' },
  { name: 'a MYSQL_PWD env value', text: 'MYSQL_PWD=hunter22', gone: 'hunter22' },
  { name: 'the --password space form', text: 'docker login -u me --password hunter2 ghcr.io', gone: 'hunter2' },
  { name: 'a double-quoted --password', text: 'docker login --password "Summer2024!" ghcr.io', gone: 'Summer2024!' },
  { name: 'a single-quoted --password', text: "docker login --password 's3cret!' ghcr.io", gone: 's3cret!' },
  { name: 'the --password= form', text: 'mysql --password=hunter2 -h db', gone: 'hunter2' },
  { name: 'an ODBC PWD', text: 'Driver={ODBC Driver 18};Server=x;UID=sa;PWD=hunter2;', gone: 'hunter2' },
  { name: 'an ODBC Pwd', text: `Server=x;Uid=sa;Pwd=${ODBC_PWD};`, gone: ODBC_PWD },
  {
    name: 'a connection string password keeps the next field',
    text: 'Server=x;User ID=u;Password=hunter2;Encrypt=True',
    gone: 'hunter2',
    exact: 'Server=x;User ID=u;[REDACTED];Encrypt=True',
  },
  {
    name: 'a long password with a symbol leaves no tail',
    text: 'DB_PASSWORD=correcthorse99!battery',
    gone: 'battery',
    exact: 'DB_[REDACTED]',
  },
  { name: 'a YAML password', text: 'password: hunter2', gone: 'hunter2' },
  { name: 'a compose POSTGRES_PASSWORD', text: '  POSTGRES_PASSWORD: s3cret!', gone: 's3cret!' },
  { name: 'a base64 YAML password', text: '  password: aHVudGVyMg==', gone: 'aHVudGVyMg==' },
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
  'set the password in the vault',
  'Lesson: call connect(host=h, password=getPassword()) inside the retry',
  'login(username=user, password=password)',
  "psycopg2.connect(host=h, password=os.environ['PGPASS'])",
  'connect(user=u, password=settings.DB_PASSWORD, port=5432)',
  'Run PGPASSWORD=$DB_PASS psql -h db to skip the prompt',
  'PASSWORD=${DB_PASSWORD}',
  'it failed because password=undefined in the env',
  '{"password": "Password", "confirm_password": "Confirm password"}',
  "errors.password = 'Password is required'",
  'password = getPassword()',
  'PASSWORD_MIN_LENGTH=12',
  'passwordHash=bcrypt.hash(pw, 10)',
  'token = estimateTokens(text)',
  'set token: claude-3.5-sonnet in the config',
  'private_key: ~/.ssh/id_ed25519',
  'token=auth.example.com/v1',
  'SharedAccessKeyName=Root',
  'the sig= parameter',
  'append ?sv=2022-11-02&sig=<signature> to the URL',
  'Okta uses Authorization: SSWS {api_token} headers',
  'pass --password option to the login command',
  'PWD=/home/user1234 is the working directory',
  '  password: string;',
  'password: z.string().min(8, "Password too short")',
  'interface User { password: string; passwordHash: string }',
  '| password | string | The user password |',
  'password: $DB_PASSWORD1',
  'password: *default_password',
  'docker login --password-stdin',
  'docker login --password "$PAT" ghcr.io',
  'docker login --password ${{ secrets.GHCR_TOKEN }}',
  "errors.password = 'Password must be at least 8 characters'",
  "const messages = { password: 'At least 8 characters' }",
  '{"forgot_password": "Forgot password?"}',
  '{"password": "Password *", "email": "Email *"}',
  '{"new_password": "New password (min. 8 characters)"}',
  '"reset_password": "Reset your password!"',
  'connect(host=h, password=hashlib.sha256(raw).hexdigest())',
  'client = Client(password=base64.b64decode(enc))',
  'call it with password=argon2.hash(pw) first',
  'authenticate(username=username, password=password1)',
  "export const storageKey = 'dashboard-layout-v3'",
  "const THEME_STORAGE_KEY = 'theme-preference-v2'",
  'Lesson: set storage_key = "uploads/2024/avatars" before the upload',
  "persist(store, { storageKey: 'hippo-settings-v2' })",
  "blob = bucket.blob(storage_key='images/user_123/profile')",
  `accountKey: '${runtimeJoin('acct_', '1234567890')}'`,
];

const ROWS: MaskRow[] = [...MASK_ROWS, ...KEEP_TEXTS.map((text) => ({ name: `keeps: ${text}`, text, gone: null }))];

describe('strict redaction covers Entra, Azure, Okta and short passwords, and keeps code', () => {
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

  it.each([
    ['password=', 22223],
    ['PGPASSWORD=', 18000],
  ])('a run of %s stays linear', (unit, times) => {
    const start = performance.now();
    redactSecretsStrict(unit.repeat(times));
    expect(performance.now() - start).toBeLessThan(500);
  });
});
