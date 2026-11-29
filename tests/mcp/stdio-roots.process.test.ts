import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initGitRepo } from '../_helpers/churn-git-repo.js';
import { HIPPO_BIN } from '../_helpers/hippo-bin.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { loadEveryTenantEntries } from '../_helpers/root-forms.js';
import { waitFor } from '../_helpers/wait-for.js';
import type { JsonObject } from '../../src/base/util/json.js';

type Frame = JsonObject;

interface Server {
  write: (msg: JsonObject) => void;
  rootsRequests: () => Frame[];
  reply: (id: number) => Promise<Frame>;
  frames: () => readonly Frame[];
}

const procs: ChildProcessWithoutNullStreams[] = [];
let pluginRoot: string;
let hippoHome: string;

function env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, HIPPO_HOME: hippoHome, HIPPO_SKIP_AUTO_INTEGRATIONS: '1', ...extra };
}

function startServer(extra: NodeJS.ProcessEnv = {}, cwd: string = pluginRoot): Server {
  const proc = spawn(process.execPath, [HIPPO_BIN, 'mcp'], {
    cwd,
    env: env(extra),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  procs.push(proc);
  const frames: Frame[] = [];
  let out = '';
  proc.stdout.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
    for (let end = out.indexOf('\n'); end !== -1; end = out.indexOf('\n')) {
      const line = out.slice(0, end).trim();
      out = out.slice(end + 1);
      if (line) frames.push(JSON.parse(line));
    }
  });
  const isReplyTo = (f: Frame, id: number): boolean => f.id === id && f.method === undefined;
  return {
    write: (msg) => {
      proc.stdin.write(`${JSON.stringify(msg)}\n`);
    },
    rootsRequests: () => frames.filter((f) => f.method === 'roots/list'),
    reply: async (id) => {
      await waitFor(() => frames.some((f) => isReplyTo(f, id)), { what: `the reply to ${id}`, timeoutMs: 20_000 });
      return frames.find((f) => isReplyTo(f, id)) ?? {};
    },
    frames: () => frames,
  };
}

async function initialize(server: Server, capabilities: JsonObject): Promise<void> {
  server.write({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities, clientInfo: { name: 'roots-test', version: '1' } },
  });
  await server.reply(1);
  server.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
}

const toolCall = (id: number, name: string, args: Record<string, string | number>) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});

const remember = (server: Server, id: number, text: string): void =>
  server.write(toolCall(id, 'hippo_remember', { text }));

async function requestsSent(server: Server, count: number): Promise<void> {
  await waitFor(() => server.rootsRequests().length >= count, { what: `${count} roots/list request(s)` });
}

async function answerWith(server: Server, nth: number, body: JsonObject): Promise<void> {
  await requestsSent(server, nth);
  server.write({ jsonrpc: '2.0', id: server.rootsRequests()[nth - 1].id, ...body });
}

async function answerRoots(server: Server, nth: number, folders: string[]): Promise<void> {
  await answerWith(server, nth, { result: { roots: folders.map((f) => ({ uri: pathToFileURL(f).href })) } });
}

const textsAt = (root: string): string[] =>
  fs.existsSync(path.join(root, 'hippo.db')) ? loadEveryTenantEntries(root).map((e) => e.content) : [];

const replyText = (frame: Frame): string => JSON.stringify(frame.result);

interface ToolResult {
  isError?: boolean;
  content: { text: string }[];
}

const toolResult = (frame: Frame): ToolResult => JSON.parse(replyText(frame));

beforeEach(() => {
  pluginRoot = makeRoot('roots-plugin', { init: false });
  hippoHome = path.join(makeRoot('roots-home', { init: false }), 'global');
});

afterEach(async () => {
  for (const proc of procs.splice(0)) {
    if (proc.exitCode !== null || proc.signalCode !== null) continue;
    const exited = once(proc, 'exit');
    proc.stdin.end();
    await exited;
  }
});

describe('stdio MCP roots', () => {
  it('saves into the project the client names, from a folder with no store', async () => {
    const empty = makeRoot('roots-empty', { init: false });
    const project = makeStore('roots-project');
    const server = startServer();
    await initialize(server, { roots: {} });
    remember(server, 2, 'roots note alpha');
    await answerRoots(server, 1, [empty, project.base]);
    await server.reply(2);
    expect(textsAt(project.root)).toEqual(['roots note alpha']);
    expect(textsAt(hippoHome)).toEqual([]);
  });

  it('sends one roots/list request for two calls sent together', async () => {
    const project = makeStore('roots-pair');
    const server = startServer();
    await initialize(server, { roots: {} });
    remember(server, 2, 'roots note first');
    remember(server, 3, 'roots note second');
    await answerRoots(server, 1, [project.base]);
    await server.reply(2);
    await server.reply(3);
    expect(server.rootsRequests()).toHaveLength(1);
    expect(textsAt(project.root).sort()).toEqual(['roots note first', 'roots note second']);
  });

  it('uses the global store and sends no roots/list when the client declares no roots', async () => {
    const project = makeStore('roots-undeclared');
    const server = startServer();
    await initialize(server, {});
    remember(server, 2, 'roots note global');
    await server.reply(2);
    expect(server.rootsRequests()).toHaveLength(0);
    expect(textsAt(hippoHome)).toEqual(['roots note global']);
    expect(textsAt(project.root)).toEqual([]);
  });

  it('uses the global store when the client answers with an empty list', async () => {
    const server = startServer();
    await initialize(server, { roots: {} });
    remember(server, 2, 'roots note fallback');
    await answerRoots(server, 1, []);
    await server.reply(2);
    expect(textsAt(hippoHome)).toEqual(['roots note fallback']);
  });

  it('answers a call at once from the global store when the client answers with an error, and asks again on the next call', async () => {
    const project = makeStore('roots-error');
    const server = startServer();
    await initialize(server, { roots: {} });
    remember(server, 2, 'roots note errored');
    await answerWith(server, 1, { error: { code: -32603, message: 'no roots here' } });
    const answered = Date.now();
    await server.reply(2);
    expect(Date.now() - answered).toBeLessThan(1500);
    expect(server.frames().filter((f) => f.id === 'hippo-roots-1' && f.method === undefined)).toEqual([]);
    remember(server, 3, 'roots note retried');
    await answerRoots(server, 2, [project.base]);
    await server.reply(3);
    expect(textsAt(hippoHome)).toEqual(['roots note errored']);
    expect(textsAt(project.root)).toEqual(['roots note retried']);
  });

  it('answers the first call from the global store when the client is slow, and asks once', async () => {
    const project = makeStore('roots-slow');
    const server = startServer();
    await initialize(server, { roots: {} });
    remember(server, 2, 'roots note slow one');
    await requestsSent(server, 1);
    await server.reply(2);
    remember(server, 3, 'roots note slow two');
    await server.reply(3);
    expect(server.rootsRequests()).toHaveLength(1);
    await answerRoots(server, 1, [project.base]);
    remember(server, 4, 'roots note slow three');
    await server.reply(4);
    expect(server.rootsRequests()).toHaveLength(1);
    expect(textsAt(hippoHome).sort()).toEqual(['roots note slow one', 'roots note slow two']);
    expect(textsAt(project.root)).toEqual(['roots note slow three']);
  });

  it('finds a store that a root gains after the roots were read, with no list_changed', async () => {
    const later = makeRoot('roots-later', { init: false });
    const server = startServer();
    await initialize(server, { roots: {} });
    remember(server, 2, 'roots note before init');
    await answerRoots(server, 1, [later]);
    await server.reply(2);
    const init = spawnSync(process.execPath, [HIPPO_BIN, 'init', '--no-hooks', '--no-schedule', '--no-learn'], {
      cwd: later,
      env: env(),
      encoding: 'utf8',
    });
    expect(init.status).toBe(0);
    remember(server, 3, 'roots note after init');
    await server.reply(3);
    expect(server.rootsRequests()).toHaveLength(1);
    expect(textsAt(path.join(later, '.hippo'))).toEqual(['roots note after init']);
    expect(textsAt(hippoHome)).toEqual(['roots note before init']);
  });

  it('skips a root that is not a local file or cannot be read as a path, and takes the next one', async () => {
    const project = makeStore('roots-skip');
    const server = startServer();
    await initialize(server, { roots: {} });
    remember(server, 2, 'roots note skip');
    await answerWith(server, 1, {
      result: {
        roots: [
          { uri: 'https://example.com/workspace' },
          { uri: 'file:///workspace/a%2Fb' },
          { uri: 7 },
          { uri: pathToFileURL(project.base).href },
        ],
      },
    });
    await server.reply(2);
    expect(textsAt(project.root)).toEqual(['roots note skip']);
  });

  it('asks again after list_changed, and drops a late answer to the request sent before it', async () => {
    const first = makeStore('roots-changed-a');
    const second = makeStore('roots-changed-b');
    const server = startServer();
    await initialize(server, { roots: { listChanged: true } });
    remember(server, 2, 'roots note one');
    await answerRoots(server, 1, [first.base]);
    await server.reply(2);

    server.write({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
    remember(server, 3, 'roots note two');
    await answerRoots(server, 2, [second.base]);
    await server.reply(3);

    server.write({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
    remember(server, 4, 'roots note three');
    await requestsSent(server, 3);
    server.write({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
    await server.reply(4);
    await answerRoots(server, 3, [first.base]);

    remember(server, 5, 'roots note four');
    await answerRoots(server, 4, [second.base]);
    await server.reply(5);

    expect(server.rootsRequests()).toHaveLength(4);
    expect(textsAt(first.root)).toEqual(['roots note one']);
    expect(textsAt(second.root).sort()).toEqual(['roots note four', 'roots note two']);
    expect(textsAt(hippoHome)).toEqual(['roots note three']);
  });

  it('keeps tenants apart on the store a root names', async () => {
    const project = makeStore('roots-tenant');
    const query = { query: 'zebracorn pelican protocol' };
    const recall = (server: Server, id: number): void => server.write(toolCall(id, 'hippo_recall', query));

    const owner = startServer({ HIPPO_TENANT: 'tenant-a' });
    await initialize(owner, { roots: {} });
    remember(owner, 2, 'zebracorn pelican protocol note');
    await answerRoots(owner, 1, [project.base]);
    await owner.reply(2);
    recall(owner, 3);
    expect(replyText(await owner.reply(3))).toContain('zebracorn pelican protocol note');

    const other = startServer({ HIPPO_TENANT: 'tenant-b' });
    await initialize(other, { roots: {} });
    recall(other, 2);
    await answerRoots(other, 1, [project.base]);
    expect(replyText(await other.reply(2))).not.toContain('zebracorn');
  });

  it('refuses a call whose roots name two projects with a store, and saves nowhere', async () => {
    const first = makeStore('roots-many-a');
    const second = makeStore('roots-many-b');
    const server = startServer();
    await initialize(server, { roots: {} });
    remember(server, 2, 'roots note ambiguous');
    await answerRoots(server, 1, [first.base, second.base]);
    const result = toolResult(await server.reply(2));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(fs.realpathSync.native(first.base));
    expect(result.content[0].text).toContain(fs.realpathSync.native(second.base));
    expect(result.content[0].text).toContain('one project per window');
    expect(textsAt(first.root)).toEqual([]);
    expect(textsAt(second.root)).toEqual([]);
    expect(textsAt(hippoHome)).toEqual([]);
  });

  it('uses the one store that two roots in the same project resolve to', async () => {
    const project = makeStore('roots-same');
    const nested = path.join(project.base, 'packages', 'app');
    fs.mkdirSync(nested, { recursive: true });
    const server = startServer();
    await initialize(server, { roots: {} });
    remember(server, 2, 'roots note same project');
    await answerRoots(server, 1, [project.base, nested]);
    expect(toolResult(await server.reply(2)).isError).toBeUndefined();
    expect(textsAt(project.root)).toEqual(['roots note same project']);
    expect(textsAt(hippoHome)).toEqual([]);
  });

  it('keeps the store of the folder the server starts in, and never asks for roots', async () => {
    const home = makeStore('roots-cwd');
    const other = makeStore('roots-cwd-other');
    const server = startServer({}, home.base);
    await initialize(server, { roots: {} });
    remember(server, 2, 'roots note cwd');
    await server.reply(2);
    expect(server.rootsRequests()).toHaveLength(0);
    expect(textsAt(home.root)).toEqual(['roots note cwd']);
    expect(textsAt(other.root)).toEqual([]);
  });

  it('drops a response whose id is not the pending roots request, and takes the right one', async () => {
    const project = makeStore('roots-mismatch');
    const decoy = makeStore('roots-mismatch-decoy');
    const server = startServer();
    await initialize(server, { roots: {} });
    remember(server, 2, 'roots note mismatch');
    await requestsSent(server, 1);
    server.write({
      jsonrpc: '2.0',
      id: 'hippo-roots-99',
      result: { roots: [{ uri: pathToFileURL(decoy.base).href }] },
    });
    await answerRoots(server, 1, [project.base]);
    await server.reply(2);
    expect(textsAt(project.root)).toEqual(['roots note mismatch']);
    expect(textsAt(decoy.root)).toEqual([]);
  });

  it('reads the git history of the project the client names, not of the folder the server starts in', async () => {
    const empty = makeRoot('roots-git-empty', { init: false });
    const repo = makeStore('roots-git');
    initGitRepo(repo.base);
    const git = (...args: string[]): void => {
      execFileSync('git', args, { cwd: repo.base, stdio: 'ignore' });
    };
    git('config', 'commit.gpgsign', 'false');
    git('commit', '--allow-empty', '-q', '-m', 'fix: the dev server port is 5173 in the vite config for local work');
    const server = startServer();
    await initialize(server, { roots: {} });
    server.write(toolCall(2, 'hippo_learn', { days: 30 }));
    await answerRoots(server, 1, [empty, repo.base]);
    const result = toolResult(await server.reply(2));
    expect(result.content[0].text).toContain('1 new');
    expect(textsAt(repo.root).some((text) => text.includes('5173'))).toBe(true);
  });
});
