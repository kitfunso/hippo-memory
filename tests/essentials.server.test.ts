// Hippo's main flows on one real store, each through the entry point a user or host calls: CLI verbs, the prompt hook, HTTP and MCP.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dirname } from 'node:path';
import { isJsonString, type JsonValue } from '../src/base/util/json.js';
import type { ServerHandle } from '../src/server.js';
import { adminActor } from '../src/api/index.js';
import { authCreateHookKey } from '../src/api/auth/hook-key.js';
import { registerWorkspace } from '../src/host/workspace-registry.js';
import { gitEnv } from '../scripts/lib/git-env.mjs';
import { apiCtx } from './_helpers/api-ctx.js';
import { makeRoot, makeStore } from './_helpers/make-root.js';
import { MODERN, modernRequest } from './_helpers/modern-mcp.js';
import { restubBeforeEach } from './_helpers/restub-before-each.js';
import { runCliAs, runCliOut } from './_helpers/run-cli-as.js';
import { get, keyFor, post, start, undoAll } from './_helpers/store-worker-server.js';

const FACT = 'the zephyrine deploy needs a signed release tag first';
const RULE = 'every quorvant reply names the file it changed';
const SERVER_FACT = 'the marlowpine queue drains every ninety seconds';
const MCP_FACT = 'the tessaline cache warms on the first request';
const PROMPT = 'what does the zephyrine deploy need';
const OFF = { embeddings: { enabled: false }, autoSleep: { enabled: false } };
const RECALL_ON = { pinnedInject: { promptRecall: true, promptRecallThreshold: 0.1, promptRecallMinShared: 1 } };
const TOOLS = ['hippo_recall', 'hippo_remember', 'hippo_context', 'hippo_status', 'hippo_outcome', 'hippo_conflicts'];

let project: string;
let home: string;
let server: ServerHandle;
let admin: string;
let hookKey: string;

beforeAll(async () => {
  home = makeRoot('essentials-home', { config: OFF });
  vi.stubEnv('HIPPO_HOME', home);
  project = makeStore('essentials', { config: { ...OFF, ...RECALL_ON } }).base;
  registerWorkspace(home, project);
  const ctx = apiCtx(home, 'default', adminActor('test'));
  try {
    hookKey = (await authCreateHookKey(ctx, { label: 'prompt-hook' })).plaintext;
  } finally {
    await ctx.store.close();
  }
  admin = keyFor(home, 'default').plaintext;
  server = await start(home);
});
restubBeforeEach('HIPPO_HOME');

afterAll(async () => {
  await undoAll();
  vi.unstubAllEnvs();
});

const cli = (args: readonly string[], input?: string) => runCliAs(args, { cwd: project, input });

async function recalledIds(query: string): Promise<string[]> {
  // SAFETY: recall --json prints { results: [{ id, ... }] }, read by id only.
  const out = JSON.parse(await runCliOut(['recall', query, '--json'], { cwd: project })) as {
    results: { id: string }[];
  };
  return out.results.map((row) => row.id);
}

async function json(res: Response): Promise<Record<string, JsonValue>> {
  const text = await res.text();
  expect(res.status, text).toBe(200);
  // SAFETY: every route and the MCP endpoint answer a JSON object on 200.
  return JSON.parse(text) as Record<string, JsonValue>;
}

async function mcp(method: string, params: Record<string, JsonValue> = {}): Promise<string> {
  const body = await json(await post(server, '/mcp', { jsonrpc: '2.0', id: 1, method, params }, admin));
  expect(body['error']).toBeUndefined();
  return JSON.stringify(body['result']);
}

async function tool(name: string, args: Record<string, JsonValue>): Promise<string> {
  // SAFETY: tools/call answers { content: [{ type: 'text', text }] }.
  const result = JSON.parse(await mcp('tools/call', { name, arguments: args })) as { content: { text: string }[] };
  return result.content.map((part) => part.text).join('\n');
}

describe('the CLI', () => {
  let factId = '';

  it('remembers a memory and a pinned rule', async () => {
    const said = await runCliOut(['remember', FACT], { cwd: project });
    factId = /Remembered \[(mem_[0-9a-f]+)\]/.exec(said)?.[1] ?? '';
    expect(factId).not.toBe('');
    expect((await cli(['remember', RULE, '--pin'])).status).toBe(0);
  });

  it('recalls the memory by its words', async () => {
    expect(await recalledIds('zephyrine deploy')).toContain(factId);
  });

  it('puts the pinned rule and the recalled memory in the prompt hook block', async () => {
    const payload = { session_id: 'essentials-1', prompt: PROMPT, hook_event_name: 'UserPromptSubmit', cwd: project };
    const args = ['context', '--pinned-only', '--include-recent', '5', '--format', 'additional-context'];
    const hook = await cli(args, JSON.stringify(payload));
    expect(hook.status, hook.stderr).toBe(0);
    expect(hook.stdout).toContain(RULE);
    expect(hook.stdout).toContain(FACT);
  });

  it('prints the context block for a session start', async () => {
    const out = await runCliOut(['context', '--budget', '2000'], { cwd: project });
    expect(out).toContain(RULE);
  });

  it('keeps the memory and the pin through a sleep', async () => {
    const slept = await cli(['sleep']);
    expect(slept.status, slept.stderr).toBe(0);
    expect(await recalledIds('zephyrine deploy')).toContain(factId);
    expect(await recalledIds('quorvant reply')).toHaveLength(1);
  });

  it('forgets the memory so recall no longer finds it', async () => {
    expect((await cli(['forget', factId])).status).toBe(0);
    expect(await recalledIds('zephyrine deploy')).not.toContain(factId);
  });
});

describe('the HTTP server', () => {
  it('stores a memory and serves it back through recall and context', async () => {
    const made = await json(await post(server, '/v1/memories', { content: SERVER_FACT }, admin));
    expect(String(made['id'])).toMatch(/^mem_/);
    const recalled = await json(await get(server, `/v1/memories?q=${encodeURIComponent('marlowpine queue')}`, admin));
    expect(JSON.stringify(recalled)).toContain(SERVER_FACT);
    const context = await json(await get(server, `/v1/context?q=${encodeURIComponent('marlowpine')}`, admin));
    expect(JSON.stringify(context)).toContain(SERVER_FACT);
  });

  it('answers the prompt hook for a registered project with its pinned rule', async () => {
    const payload = {
      session_id: 'essentials-2',
      prompt: 'quorvant reply',
      hook_event_name: 'UserPromptSubmit',
      cwd: project,
    };
    const res = await post(server, '/v1/context/prompt', payload, hookKey);
    // SAFETY: a 200 from the prompt hook route is the hook envelope, read field by field below.
    const body = (await json(res)) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
    expect(body.hookSpecificOutput?.hookEventName).toBe('UserPromptSubmit');
    expect(body.hookSpecificOutput?.additionalContext).toContain(RULE);
  });
});

describe('the MCP tools', () => {
  it('lists the core tools', async () => {
    const listed = await mcp('tools/list');
    for (const name of TOOLS) expect(listed).toContain(`"${name}"`);
  });

  it('remembers, recalls and builds context through the tools', async () => {
    expect(await tool('hippo_remember', { text: MCP_FACT })).toContain('mem_');
    expect(await tool('hippo_recall', { query: 'tessaline cache' })).toContain(MCP_FACT);
    // A daemon run outside a git checkout has no git topic, so context lists the strongest memories.
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(project);
    const kept = gitEnv();
    for (const name of Object.keys(process.env)) if (!(name in kept)) vi.stubEnv(name, undefined);
    vi.stubEnv('GIT_CEILING_DIRECTORIES', dirname(project));
    try {
      expect(await tool('hippo_context', { budget: 2000 })).toContain(MCP_FACT);
    } finally {
      cwd.mockRestore();
    }
    const status = await tool('hippo_status', {});
    expect(status).toMatch(/^Memories: [1-9]\d* \(\d+ pinned, 0 errors\)$/m);
    expect(status).toMatch(/^Open conflicts: 0$/m);
  });
});

describe('the MCP endpoint over HTTP', () => {
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  const send = (headers: Record<string, string>): Promise<Response> =>
    fetch(`${server.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${admin}`, ...headers },
      body: JSON.stringify(ping),
    });

  it.each(['GET', 'DELETE', 'PUT'])('answers %s with 405 and names POST', async (method) => {
    const res = await fetch(`${server.url}/mcp`, { method });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
    expect(await res.json()).toEqual({ error: 'method not allowed' });
  });

  it('answers ping with an empty result', async () => {
    expect(await mcp('ping')).toBe('{}');
  });

  it('refuses a protocol version header it does not speak, with 400 and the versions it does', async () => {
    const res = await send({ 'mcp-protocol-version': '1900-01-01' });
    expect(res.status).toBe(400);
    const supported = [MODERN, '2025-11-25', '2025-06-18', '2024-11-05'];
    const error = {
      code: -32022,
      message: 'Unsupported protocol version',
      data: { supported, requested: '1900-01-01' },
    };
    expect(await res.json()).toEqual({ jsonrpc: '2.0', id: 1, error });
    for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
      expect((await send({ 'mcp-protocol-version': version })).status).toBe(200);
    }
  });
});

describe('the MCP endpoint, by the version the client speaks', () => {
  const MODERN_FACT = 'the pellucine index rebuilds after each merge';
  const OLD_FACT = 'the ostravane worker retries three times';
  type Sent = { jsonrpc: '2.0'; id: number; method: string; params: Record<string, JsonValue> };

  async function send(sent: Sent, headers: Record<string, string>) {
    const res = await fetch(`${server.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${admin}`, ...headers },
      body: JSON.stringify(sent),
    });
    return { status: res.status, body: await res.json() };
  }

  const modernHeaders = ({ method, params }: Sent) => ({
    'mcp-protocol-version': MODERN,
    'mcp-method': method,
    ...(isJsonString(params.name) && { 'mcp-name': params.name }),
  });
  const modern = (sent: Sent, headers: Record<string, string> = modernHeaders(sent)) => send(sent, headers);
  const call = (name: string, args: Record<string, string>) =>
    modernRequest(7, 'tools/call', { name, arguments: args });

  it('a client that speaks only 2026-07-28 discovers, lists, saves and recalls', async () => {
    const found = await modern(modernRequest(1, 'server/discover'));
    expect(found).toMatchObject({
      status: 200,
      body: {
        id: 1,
        result: {
          resultType: 'complete',
          supportedVersions: [MODERN, '2025-11-25', '2025-06-18', '2024-11-05'],
          capabilities: { tools: {} },
          ttlMs: 0,
          cacheScope: 'private',
          _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'hippo-memory' } },
        },
      },
    });
    const { body: listed } = await modern(modernRequest(2, 'tools/list'));
    expect(listed.result).toMatchObject({ resultType: 'complete', ttlMs: 0, cacheScope: 'private' });
    expect(listed.result.tools.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(TOOLS));

    const saved = await modern(call('hippo_remember', { text: MODERN_FACT }));
    expect(saved).toMatchObject({ status: 200, body: { result: { resultType: 'complete' } } });
    expect(saved.body.result.isError).toBeUndefined();
    const recalled = await modern(call('hippo_recall', { query: 'pellucine index' }));
    expect(recalled.body.result.content[0].text).toContain(MODERN_FACT);
  });

  it('reads a tool name that the header carries as base64', async () => {
    const sent = call('hippo_status', {});
    const name = `=?base64?${Buffer.from('hippo_status').toString('base64')}?=`;
    expect((await modern(sent, { ...modernHeaders(sent), 'mcp-name': name })).status).toBe(200);
  });

  const list = modernRequest(3, 'tools/list');
  const status = call('hippo_status', {});
  const without = (sent: Sent, name: string) =>
    Object.fromEntries(Object.entries(modernHeaders(sent)).filter(([header]) => header !== name));
  const noCapabilities = { ...list, params: { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN } } };
  it.each([
    ['no version header', list, without(list, 'mcp-protocol-version'), -32020],
    ['another version header', list, { ...modernHeaders(list), 'mcp-protocol-version': '2025-11-25' }, -32020],
    ['no method header', list, without(list, 'mcp-method'), -32020],
    ['another method header', list, { ...modernHeaders(list), 'mcp-method': 'tools/call' }, -32020],
    ['no tool name header', status, without(status, 'mcp-name'), -32020],
    ['another tool name header', status, { ...modernHeaders(status), 'mcp-name': 'hippo_recall' }, -32020],
    ['a version header and no _meta', { ...list, params: {} }, modernHeaders(list), -32602],
    ['no client capabilities', noCapabilities, modernHeaders(list), -32602],
    [
      'a later version',
      modernRequest(3, 'tools/list', {}, {}, '2099-01-01'),
      { ...modernHeaders(list), 'mcp-protocol-version': '2099-01-01' },
      -32022,
    ],
  ])('refuses a 2026-07-28 request with %s', async (_what, sent, headers, code) => {
    expect(await modern(sent, headers)).toMatchObject({ status: 400, body: { id: sent.id, error: { code } } });
  });

  it.each(['prompts/list', 'initialize', 'ping'])(
    'answers 404 to %s, which 2026-07-28 or hippo does not have',
    async (method) => {
      const error = { code: -32601, message: `Method not found: ${method}` };
      expect(await modern(modernRequest(4, method))).toEqual({ status: 404, body: { jsonrpc: '2.0', id: 4, error } });
    },
  );

  it('answers a client of an older version as before, with none of the new fields', async () => {
    const old = (method: string, params: Record<string, JsonValue> = {}) =>
      send({ jsonrpc: '2.0', id: 5, method, params }, { 'mcp-protocol-version': '2025-11-25' });
    const hello = await old('initialize', { protocolVersion: '2025-11-25', capabilities: {} });
    expect(hello.status).toBe(200);
    expect(hello.body.result).toEqual({
      protocolVersion: '2025-11-25',
      capabilities: { tools: {} },
      serverInfo: { name: 'hippo-memory', version: expect.any(String) },
    });
    expect(Object.keys((await old('tools/list')).body.result)).toEqual(['tools']);
    const saved = await old('tools/call', { name: 'hippo_remember', arguments: { text: OLD_FACT } });
    expect(Object.keys(saved.body.result)).toEqual(['content']);
    const recalled = await old('tools/call', { name: 'hippo_recall', arguments: { query: 'ostravane worker' } });
    expect(recalled.body.result.content[0].text).toContain(OLD_FACT);
    for (const method of ['server/discover', 'prompts/list']) {
      const error = { code: -32601, message: `Method not found: ${method}` };
      expect(await old(method)).toEqual({ status: 200, body: { jsonrpc: '2.0', id: 5, error } });
    }
  });
});
