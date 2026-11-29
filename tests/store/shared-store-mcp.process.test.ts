// MCP on a shared store stamps the caller's X-Hippo-Project, refuses memory tools without one, and never stamps the served folder's ''.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { adminActor, learn, MCP_LEARN } from '../../src/api/index.js';
import type { JsonValue } from '../../src/base/util/json.js';
import { cliStdioHost } from '../../src/surface/cli/api-context.js';
import { sharedStoreRefusal } from '../../src/surface/mcp/shared-gate.js';
import { handleMcpRequest } from '../../src/surface/mcp/server.js';
import { TOOLS } from '../../src/surface/mcp/tools.js';
import { serve, type ServerHandle } from '../../src/server.js';
import { serveKeyed } from '../_helpers/keyed-server.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';
import { processGit } from '../../src/infra/git-runner.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

type ToolReply = { result?: { content: Array<{ text: string }>; isError?: boolean } };
const OFF = ['hippo_learn', 'hippo_share', 'hippo_resolve', 'hippo_peers'];
const STDIO_OFF = ['hippo_share', 'hippo_peers'];
const OPEN = new Map<string, Record<string, JsonValue>>([['hippo_predict_baserate', { class_tag: 'gate-check' }]]);

let tmp: string;
let handle: ServerHandle | null = null;

/** `<tmp>/srv/hippo-team`, a folder with no project marker, so the folder stamp is '' (user-global). */
function flaggedStore(): string {
  const store = path.join(tmp, 'srv', 'hippo-team');
  fs.mkdirSync(store, { recursive: true });
  initTestStore(store);
  fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ sharedStore: true }));
  return store;
}

async function mcp<T>(
  h: ServerHandle,
  method: string,
  params?: Record<string, JsonValue>,
  headers: Record<string, string> = {},
): Promise<T> {
  const res = await fetch(`${h.url}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  // SAFETY: handleMcpRequest fixes the JSON-RPC envelope; each caller names only the fields it asserts on.
  return (await res.json()) as T;
}

function repoWithOneFix(): string {
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args: string[]): void => {
    execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  };
  git('init');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.com');
  fs.writeFileSync(path.join(repo, 'db.ts'), 'export const timeout = 30;\n');
  git('add', '.');
  git('commit', '-m', 'fix: pool timeout bumped to 30s in src/db/index.ts');
  return repo;
}

beforeEach(() => {
  tmp = makeRoot('shared-mcp', { init: false });
  vi.stubEnv('HIPPO_HOME', path.join(tmp, 'global'));
});

afterEach(async () => {
  await handle?.stop();
  handle = null;
});

describe('MCP writes on a shared store', () => {
  it('HTTP MCP hippo_remember with no project header is refused and stores nothing', async () => {
    const store = flaggedStore();
    handle = await serveKeyed({ hippoRoot: store, port: 0 }, serve);
    const body = await mcp<ToolReply>(handle, 'tools/call', {
      name: 'hippo_remember',
      arguments: { text: 'the staging database restarts at noon on sundays' },
    });
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content[0]?.text).toBe(
      "hippo_remember needs the caller's project on a shared store; the client sends it in the X-Hippo-Project header",
    );
    expect(loadAllEntries(store, 'default')).toEqual([]);
  });

  it('HTTP MCP hippo_remember stamps the X-Hippo-Project name', async () => {
    const store = flaggedStore();
    handle = await serveKeyed({ hippoRoot: store, port: 0 }, serve);
    const body = await mcp<ToolReply>(
      handle,
      'tools/call',
      {
        name: 'hippo_remember',
        arguments: { text: 'the staging database restarts at noon on sundays' },
      },
      { 'x-hippo-project': 'acme' },
    );
    expect(body.result?.content[0]?.text).toMatch(/Remembered/);
    expect(loadAllEntries(store, 'default').map((e) => e.originProject)).toEqual(['acme']);
  });

  it('learn with the MCP profile stores NULL rows', async () => {
    const store = flaggedStore();
    const ctx = apiCtx(store, 'default', adminActor('shared-store-mcp-test'));
    const result = await learn(ctx, { repoPath: repoWithOneFix(), days: 7, profile: MCP_LEARN, git: processGit });
    expect(result.added).toBe(1);
    const rows = loadAllEntries(store, 'default');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.originProject).toBeNull();
  });

  it('hippo_remember takes exactly text, error, pin, tag, personal and lead_in', async () => {
    handle = await serveKeyed({ hippoRoot: flaggedStore(), port: 0 }, serve);
    const body = await mcp<{ result?: { tools: Array<{ name: string; inputSchema: { properties: object } }> } }>(
      handle,
      'tools/list',
    );
    const tool = body.result?.tools.find((t) => t.name === 'hippo_remember');
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual([
      'error',
      'lead_in',
      'personal',
      'pin',
      'tag',
      'text',
    ]);
  });
});

describe('the MCP tool gate on a shared store', () => {
  it('turns learn, share, resolve and peers off, opens baserate, and needs a project for every other tool', async () => {
    const store = flaggedStore();
    handle = await serveKeyed({ hippoRoot: store, port: 0 }, serve);
    const headerSets: Record<string, string>[] = [{}, { 'x-hippo-project': 'acme' }];
    for (const { name } of TOOLS) {
      for (const headers of headerSets) {
        const label = `${name} ${'x-hippo-project' in headers ? 'with' : 'without'} a project`;
        const reply = (await mcp<ToolReply>(handle, 'tools/call', { name, arguments: OPEN.get(name) ?? {} }, headers))
          .result;
        const text = reply?.content[0]?.text ?? '';
        if (OFF.includes(name)) {
          expect(reply?.isError, label).toBe(true);
          expect(text, label).toMatch(new RegExp(`^${name} is off on a shared store: it `));
        } else if (OPEN.has(name) || 'x-hippo-project' in headers) {
          expect(text, label).not.toMatch(/on a shared store/);
        } else {
          expect(reply?.isError, label).toBe(true);
          expect(text, label).toBe(
            `${name} needs the caller's project on a shared store; the client sends it in the X-Hippo-Project header`,
          );
        }
      }
    }
    expect(loadAllEntries(store, 'default')).toEqual([]);
  });

  it('stdio hippo_share and hippo_peers on a shared store answer a tool error that says why and copy nothing', async () => {
    initTestStore(path.join(tmp, 'global'));
    const store = flaggedStore();
    const row = createMemory('the nightly export job truncates unicode names, set the client encoding first', {
      pinned: true,
      tags: ['error', 'gotcha'],
    });
    writeEntry(store, row);
    await cliStdioHost().runFrame(new AbortController().signal, async (contextFor) => {
      const calls: ReadonlyArray<readonly [string, Record<string, JsonValue>]> = [
        ['hippo_share', { id: row.id, force: true }],
        ['hippo_peers', {}],
      ];
      for (const [name, args] of calls) {
        const request = { jsonrpc: '2.0' as const, id: 1, method: 'tools/call', params: { name, arguments: args } };
        const reply = await handleMcpRequest(request, contextFor(store, 'default'));
        expect(reply?.error, name).toBeUndefined();
        expect(reply, name).toMatchObject({
          result: {
            isError: true,
            content: [{ text: expect.stringMatching(new RegExp(`^${name} is off on a shared store`)) }],
          },
        });
      }
    });
    expect(loadAllEntries(path.join(tmp, 'global'), 'default')).toEqual([]);
  });

  it('gates only hippo_share and hippo_peers on stdio: every other tool runs on a shared store without a project', async () => {
    await cliStdioHost().runFrame(new AbortController().signal, async (contextFor) => {
      const ctx = contextFor(flaggedStore(), 'default');
      for (const { name } of TOOLS) {
        const refusal = sharedStoreRefusal(name, ctx);
        if (STDIO_OFF.includes(name)) {
          expect(refusal, name).toMatch(new RegExp(`^${name} is off on a shared store: it `));
        } else {
          expect(refusal, name).toBeUndefined();
        }
      }
    });
  });
});
