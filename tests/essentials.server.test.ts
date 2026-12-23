// Hippo's main flows on one real store, each through the entry point a user or host calls: CLI verbs, the prompt hook, HTTP and MCP.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dirname } from 'node:path';
import type { JsonValue } from '../src/base/util/json.js';
import type { ServerHandle } from '../src/server.js';
import { adminActor } from '../src/api/index.js';
import { authCreateHookKey } from '../src/api/auth/hook-key.js';
import { registerWorkspace } from '../src/host/workspace-registry.js';
import { gitEnv } from '../scripts/lib/git-env.mjs';
import { apiCtx } from './_helpers/api-ctx.js';
import { makeRoot, makeStore } from './_helpers/make-root.js';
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

  it('refuses a protocol version header it does not speak, with 400', async () => {
    for (const version of ['1900-01-01', '2026-07-28']) {
      expect((await send({ 'mcp-protocol-version': version })).status).toBe(400);
    }
    for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
      expect((await send({ 'mcp-protocol-version': version })).status).toBe(200);
    }
  });

  it('refuses a web page of another host with 403, and lets its own host and editors in', async () => {
    const port = new URL(server.url).port;
    for (const origin of ['https://other.example', `http://127.0.0.1:1`, 'http://']) {
      expect((await send({ origin })).status, origin).toBe(403);
    }
    const own = [server.url, `http://localhost:${port}`, `http://[::1]:${port}`, `https://127.0.0.1:${port}`];
    for (const origin of [...own, 'null', 'vscode-webview://abc']) {
      expect((await send({ origin })).status, origin).toBe(200);
    }
  });
});
