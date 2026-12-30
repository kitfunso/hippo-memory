/** integrations/company-server.json fits the MCP Registry's public schema, and an MCP client that follows it reaches `hippo serve`. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeRoot } from '../_helpers/make-root.js';
import { schemaProblems } from '../_helpers/json-schema.js';
import { serveKeyed, type KeyedServer } from '../_helpers/keyed-server.js';

const ROOT = join(import.meta.dirname, '..', '..');
const readJson = (rel: string) => JSON.parse(readFileSync(join(ROOT, rel), 'utf8'));
const SCHEMA = readJson('tests/fixtures/mcp-registry/server.schema.json');
const EXAMPLE = readJson('integrations/company-server.json');
const [REMOTE] = EXAMPLE.remotes;

/** The headers a client sends once a person has filled in the example. */
function headersOf(key: string, project?: string): Record<string, string> {
  const [auth, projectHeader] = REMOTE.headers;
  const filled = { [auth.name]: auth.value.replace('{hippo_api_key}', key) };
  return project === undefined ? filled : { ...filled, [projectHeader.name]: project };
}

describe('the example against the public schema', () => {
  it('fits', () => {
    expect(schemaProblems(SCHEMA, EXAMPLE)).toEqual([]);
  });

  it('declares the variable its key header asks for', () => {
    expect(Object.keys(REMOTE.headers[0].variables)).toEqual(['hippo_api_key']);
    expect(REMOTE.headers[0].value).toContain('{hippo_api_key}');
  });

  it.each([
    ['without the url', { remotes: [{ ...REMOTE, url: undefined }] }, 'missing url'],
    [
      'with a url that is not http',
      { remotes: [{ ...REMOTE, url: 'hippo.example.com/mcp' }] },
      'remotes[0].url: does not match',
    ],
    ['with a transport no client knows', { remotes: [{ ...REMOTE, type: 'http' }] }, 'must be one of streamable-http'],
    [
      'with a secret flag that is text',
      { remotes: [{ ...REMOTE, headers: [{ name: 'A', isSecret: 'yes' }] }] },
      'isSecret: must be of type boolean',
    ],
    ['without a name', { name: undefined }, 'missing name'],
    ['with a name that is no reverse-DNS name', { name: 'hippo' }, 'name: does not match'],
  ])('does not fit %s', (_, change, says) => {
    const copy = JSON.parse(JSON.stringify({ ...EXAMPLE, ...change }));
    expect(schemaProblems(SCHEMA, copy).join('\n')).toContain(says);
  });

  it('holds no key, only a place for one', () => {
    expect(JSON.stringify(EXAMPLE)).not.toMatch(/hk_/);
    expect(REMOTE.headers[0]).toMatchObject({ name: 'Authorization', isSecret: true, value: 'Bearer {hippo_api_key}' });
  });
});

describe('hippo serve at the path and with the headers of the example', () => {
  let server: KeyedServer | undefined;
  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  async function serveStore(sharedStore: boolean): Promise<KeyedServer> {
    const hippoRoot = makeRoot('company-server', { config: { sharedStore, embeddings: { enabled: false } } });
    server = await serveKeyed({ hippoRoot, port: 0 });
    return server;
  }
  async function send(url: string, headers: Record<string, string>, method: string, params = {}) {
    const res = await fetch(new URL(new URL(REMOTE.url).pathname, url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return { status: res.status, text: await res.text() };
  }

  it('answers with the memory tools, and refuses a wrong key', async () => {
    const { url, key } = await serveStore(false);
    const listed = await send(url, headersOf(key), 'tools/list');
    expect(listed.status).toBe(200);
    expect(listed.text).toContain('"hippo_recall"');
    expect((await send(url, headersOf('hk_wrong'), 'tools/list')).status).toBe(401);
  });

  it('saves on a shared store once the project header is sent as its placeholder shows', async () => {
    const { url, key } = await serveStore(true);
    const save = { name: 'hippo_remember', arguments: { text: 'Birch invoices use pence.' } };
    expect((await send(url, headersOf(key), 'tools/call', save)).text).toContain('X-Hippo-Project');
    const sent = await send(url, headersOf(key, REMOTE.headers[1].placeholder), 'tools/call', save);
    expect(sent.status).toBe(200);
    expect(sent.text).toContain('Remembered');
  });
});
