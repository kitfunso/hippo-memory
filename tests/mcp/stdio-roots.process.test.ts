import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initGitRepo } from '../_helpers/churn-git-repo.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { HIPPO_BIN } from '../_helpers/hippo-bin.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { modernRequest } from '../_helpers/modern-mcp.js';
import { loadEveryTenantEntries, writeEntriesTogether } from '../_helpers/root-forms.js';
import { waitFor } from '../_helpers/wait-for.js';
import type { JsonObject } from '../../src/base/util/json.js';
import { resolveProjectIdentity } from '../../src/host/project-identity.js';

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

function gitIn(dir: string, ...args: string[]): void {
  execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
}

function commitIn(dir: string, message: string): void {
  gitIn(dir, 'config', 'commit.gpgsign', 'false');
  gitIn(dir, 'commit', '--allow-empty', '-q', '-m', message);
}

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

  it('reads the notes of the one git folder the client names, when it has no store', async () => {
    const folder = makeRoot('roots-git-only', { init: false });
    initGitRepo(folder);
    const [own, other] = ['the Friday pack is the claims list', 'the Friday pack is the menu'];
    const origins = [resolveProjectIdentity(folder).name, 'github.com/birch/reports'];
    writeEntriesTogether(
      hippoHome,
      [own, other].map((text, i) => ({ ...createMemory(text), originProject: origins[i] })),
    );
    const server = startServer();
    await initialize(server, { roots: {} });
    server.write(toolCall(2, 'hippo_recall', { query: 'Friday pack' }));
    await answerRoots(server, 1, [folder]);
    server.write(toolCall(3, 'hippo_context', {}));
    for (const text of [replyText(await server.reply(2)), replyText(await server.reply(3))]) {
      expect([text.includes(own), text.includes(other)]).toEqual([true, false]);
    }
  });

  it('refuses to read or save when the client names two projects with no store', async () => {
    const [alder, birch] = ['roots-alder', 'roots-birch'].map((name) => makeRoot(name, { init: false }));
    for (const folder of [alder, birch]) initGitRepo(folder);
    const cedar = 'the Friday pack is the menu of Cedar';
    writeEntriesTogether(hippoHome, [{ ...createMemory(cedar), originProject: 'github.com/cedar/reports' }]);
    const server = startServer();
    await initialize(server, { roots: {} });
    server.write(toolCall(2, 'hippo_recall', { query: 'Friday pack' }));
    await answerRoots(server, 1, [alder, birch]);
    remember(server, 3, 'roots note of nobody');
    for (const result of [toolResult(await server.reply(2)), toolResult(await server.reply(3))]) {
      expect(result.content[0].text).not.toContain('Cedar');
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('name 2 projects: ');
      for (const folder of [alder, birch]) expect(result.content[0].text).toContain(fs.realpathSync.native(folder));
    }
    expect(textsAt(hippoHome)).toEqual([cedar]);
  });

  it('reads for the repo when the client names it, a folder below it and its worktree, with no store', async () => {
    const repo = makeRoot('roots-repo', { init: false });
    initGitRepo(repo);
    commitIn(repo, 'first');
    const nested = path.join(repo, 'packages', 'app');
    fs.mkdirSync(nested, { recursive: true });
    const worktree = path.join(makeRoot('roots-worktree', { init: false }), 'fix');
    gitIn(repo, 'worktree', 'add', '-q', worktree);
    const [own, other] = ['the Friday pack is the claims list', 'the Friday pack is the menu'];
    const origins = [resolveProjectIdentity(repo).name, 'github.com/cedar/reports'];
    writeEntriesTogether(
      hippoHome,
      [own, other].map((text, i) => ({ ...createMemory(text), originProject: origins[i] })),
    );
    const server = startServer();
    await initialize(server, { roots: {} });
    server.write(toolCall(2, 'hippo_recall', { query: 'Friday pack' }));
    await answerRoots(server, 1, [nested, repo, worktree]);
    const text = replyText(await server.reply(2));
    expect([text.includes(own), text.includes(other)]).toEqual([true, false]);
  });

  it.each([
    ['in the linked worktree', false],
    ['elsewhere, with the linked worktree as its root', true],
  ])('reads and saves in the project store when it starts %s', async (_where, named) => {
    const project = makeStore('roots-tree');
    initGitRepo(project.base);
    commitIn(project.base, 'first');
    const tree = path.join(makeRoot('roots-tree-out', { init: false }), 'fix');
    gitIn(project.base, 'worktree', 'add', '-q', tree);
    const rule = 'send the Friday pack twice';
    const saved = spawnSync(process.execPath, [HIPPO_BIN, 'remember', rule, '--pin'], {
      cwd: project.base,
      env: env(),
      encoding: 'utf8',
    });
    expect(saved.status, saved.stderr).toBe(0);
    const server = startServer({}, named ? pluginRoot : tree);
    await initialize(server, { roots: {} });
    server.write(toolCall(2, 'hippo_recall', { query: 'Friday pack' }));
    if (named) await answerRoots(server, 1, [tree]);
    server.write(toolCall(3, 'hippo_context', {}));
    for (const id of [2, 3]) expect(replyText(await server.reply(id))).toContain(rule);
    remember(server, 4, 'roots note from the worktree');
    await server.reply(4);
    expect(textsAt(project.root).sort()).toEqual(['roots note from the worktree', rule]);
    expect(textsAt(hippoHome)).toEqual([]);
    expect(server.rootsRequests()).toHaveLength(named ? 1 : 0);
  });

  it('uses the one project with a store when the client also names a folder without one', async () => {
    const project = makeStore('roots-stored');
    const plain = makeRoot('roots-plain', { init: false });
    initGitRepo(plain);
    const server = startServer();
    await initialize(server, { roots: {} });
    remember(server, 2, 'roots note stored');
    await answerRoots(server, 1, [plain, project.base]);
    expect(toolResult(await server.reply(2)).isError).toBeUndefined();
    expect([textsAt(project.root), textsAt(hippoHome)]).toEqual([['roots note stored'], []]);
  });

  it('asks a 2026-07-28 client for its roots in the reply, and saves into the project the next call names', async () => {
    const project = makeStore('roots-modern');
    const second = makeStore('roots-modern-other');
    const server = startServer();
    const rememberWith = (id: number, folders?: string[]): Promise<Frame> => {
      const roots = folders && { roots: folders.map((f) => ({ uri: pathToFileURL(f).href })) };
      const params = { name: 'hippo_remember', arguments: { text: 'roots note modern' } };
      const answered = roots === undefined ? params : { ...params, inputResponses: { roots } };
      server.write(modernRequest(id, 'tools/call', answered, { roots: {} }));
      return server.reply(id);
    };
    expect((await rememberWith(1)).result).toMatchObject({
      resultType: 'input_required',
      inputRequests: { roots: { method: 'roots/list' } },
    });
    const both = (await rememberWith(2, [project.base, second.base])).result;
    expect(both).toMatchObject({ resultType: 'complete', isError: true });
    expect(textsAt(project.root)).toEqual([]);
    expect((await rememberWith(3, [project.base])).result).toMatchObject({ resultType: 'complete' });
    expect(textsAt(project.root)).toEqual(['roots note modern']);
    expect(textsAt(hippoHome)).toEqual([]);
    expect(server.rootsRequests()).toEqual([]);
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

  it('answers a call from the global store when the client answers with an error, and asks again on the next call', async () => {
    const project = makeStore('roots-error');
    const server = startServer();
    await initialize(server, { roots: {} });
    remember(server, 2, 'roots note errored');
    await answerWith(server, 1, { error: { code: -32603, message: 'no roots here' } });
    await server.reply(2);
    expect(server.frames().filter((f) => f.id === 'hippo-roots-1' && f.method === undefined)).toEqual([]);
    remember(server, 3, 'roots note retried');
    await answerRoots(server, 2, [project.base]);
    await server.reply(3);
    expect(textsAt(hippoHome)).toEqual(['roots note errored']);
    expect(textsAt(project.root)).toEqual(['roots note retried']);
  });

  it('asks again on the next call when the error answer comes after the wait expired', async () => {
    const project = makeStore('roots-late-error');
    const server = startServer();
    await initialize(server, { roots: {} });
    remember(server, 2, 'roots note late error');
    await requestsSent(server, 1);
    await server.reply(2);
    await answerWith(server, 1, { error: { code: -32603, message: 'no roots here' } });
    remember(server, 3, 'roots note after late error');
    await answerRoots(server, 2, [project.base]);
    await server.reply(3);
    expect(server.rootsRequests()).toHaveLength(2);
    expect(textsAt(hippoHome)).toEqual(['roots note late error']);
    expect(textsAt(project.root)).toEqual(['roots note after late error']);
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
    expect(result.content[0].text).toContain('name 2 projects: ');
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

  it('counts two roots whose store is one folder through a junction as one project', async () => {
    const project = makeStore('roots-linked');
    const alias = makeRoot('roots-linked-alias', { init: false });
    fs.symlinkSync(project.root, path.join(alias, '.hippo'), 'junction');
    const server = startServer();
    await initialize(server, { roots: {} });
    remember(server, 2, 'roots note linked');
    await answerRoots(server, 1, [alias, project.base]);
    expect(toolResult(await server.reply(2)).isError).toBeUndefined();
    expect(textsAt(project.root)).toEqual(['roots note linked']);
    expect(textsAt(hippoHome)).toEqual([]);
  });

  it('keeps the store of the folder the server starts in, and never asks for roots', async () => {
    const home = makeStore('roots-cwd');
    const server = startServer({}, home.base);
    await initialize(server, { roots: {} });
    remember(server, 2, 'roots note cwd');
    await server.reply(2);
    expect(server.rootsRequests()).toHaveLength(0);
    expect(textsAt(home.root)).toEqual(['roots note cwd']);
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
    commitIn(repo.base, 'fix: the dev server port is 5173 in the vite config for local work');
    const server = startServer();
    await initialize(server, { roots: {} });
    server.write(toolCall(2, 'hippo_learn', { days: 30 }));
    await answerRoots(server, 1, [empty, repo.base]);
    const result = toolResult(await server.reply(2));
    expect(result.content[0].text).toContain('1 new');
    expect(textsAt(repo.root).some((text) => text.includes('5173'))).toBe(true);
  });

  it('reads the git history of the project that holds the store, not of a nested checkout a root names first', async () => {
    const project = makeStore('roots-git-parent');
    initGitRepo(project.base);
    commitIn(project.base, 'fix: the dev server port is 5173 in the vite config for local work');
    const nested = path.join(project.base, 'vendor', 'lib');
    fs.mkdirSync(nested, { recursive: true });
    initGitRepo(nested);
    commitIn(nested, 'fix: the vendored lib pins the lodash range to 4.17 for its own build');
    const server = startServer();
    await initialize(server, { roots: {} });
    server.write(toolCall(2, 'hippo_learn', { days: 30 }));
    await answerRoots(server, 1, [nested, project.base]);
    const result = toolResult(await server.reply(2));
    expect(result.content[0].text).toContain('1 new');
    const saved = textsAt(project.root);
    expect(saved.some((text) => text.includes('5173'))).toBe(true);
    expect(saved.some((text) => text.includes('lodash'))).toBe(false);
  });

  it.each([
    { order: 'the linked checkout first', linkedFirst: true },
    { order: 'the project first', linkedFirst: false },
  ])(
    'reads the git history of the project, not of a checkout whose store is a link to it, with $order',
    async ({ linkedFirst }) => {
      const project = makeStore('roots-link-git');
      initGitRepo(project.base);
      commitIn(project.base, 'fix: the dev server port is 5173 in the vite config for local work');
      const linked = makeRoot('roots-link-git-checkout', { init: false });
      initGitRepo(linked);
      commitIn(linked, 'fix: the linked checkout pins the lodash range to 4.17 for its own build');
      fs.symlinkSync(project.root, path.join(linked, '.hippo'), 'junction');
      const server = startServer();
      await initialize(server, { roots: {} });
      server.write(toolCall(2, 'hippo_learn', { days: 30 }));
      await answerRoots(server, 1, linkedFirst ? [linked, project.base] : [project.base, linked]);
      const result = toolResult(await server.reply(2));
      expect(result.content[0].text).toContain('1 new');
      const saved = textsAt(project.root);
      expect(saved.some((text) => text.includes('5173'))).toBe(true);
      expect(saved.some((text) => text.includes('lodash'))).toBe(false);
    },
  );

  it('reads the git history of the only root, a nested checkout, when the project above it holds the store', async () => {
    const project = makeStore('roots-git-nested-only');
    initGitRepo(project.base);
    commitIn(project.base, 'fix: the dev server port is 5173 in the vite config for local work');
    const nested = path.join(project.base, 'vendor', 'lib');
    fs.mkdirSync(nested, { recursive: true });
    initGitRepo(nested);
    commitIn(nested, 'fix: the vendored lib pins the lodash range to 4.17 for its own build');
    const server = startServer();
    await initialize(server, { roots: {} });
    server.write(toolCall(2, 'hippo_learn', { days: 30 }));
    await answerRoots(server, 1, [nested]);
    const result = toolResult(await server.reply(2));
    expect(result.content[0].text).toContain('1 new');
    const saved = textsAt(project.root);
    expect(saved.some((text) => text.includes('lodash'))).toBe(true);
    expect(saved.some((text) => text.includes('5173'))).toBe(false);
  });

  it('reads the git history of the only root, a repo below a store folder that is not a repo', async () => {
    const store = makeStore('roots-git-above');
    const repo = path.join(store.base, 'work', 'app');
    fs.mkdirSync(repo, { recursive: true });
    initGitRepo(repo);
    commitIn(repo, 'fix: the dev server port is 5173 in the vite config for local work');
    const server = startServer();
    await initialize(server, { roots: {} });
    server.write(toolCall(2, 'hippo_learn', { days: 30 }));
    await answerRoots(server, 1, [repo]);
    const result = toolResult(await server.reply(2));
    expect(result.content[0].text).toContain('1 new');
    expect(textsAt(store.root).some((text) => text.includes('5173'))).toBe(true);
  });

  it('reads the git history of the only root when it is a file inside the project', async () => {
    const store = makeStore('roots-git-file');
    initGitRepo(store.base);
    commitIn(store.base, 'fix: the dev server port is 5173 in the vite config for local work');
    const readme = path.join(store.base, 'README.md');
    fs.writeFileSync(readme, 'readme\n');
    const server = startServer();
    await initialize(server, { roots: {} });
    server.write(toolCall(2, 'hippo_learn', { days: 30 }));
    await answerRoots(server, 1, [readme]);
    const result = toolResult(await server.reply(2));
    expect(result.content[0].text).toContain('1 new');
    expect(textsAt(store.root).some((text) => text.includes('5173'))).toBe(true);
  });

  it('keeps the identity of the project whose store is a link into another checkout', async () => {
    const checkout = makeStore('roots-identity-data');
    initGitRepo(checkout.base);
    commitIn(checkout.base, 'fix: the other checkout pins the lodash range to 4.17 for its own build');
    const project = makeRoot('roots-identity-project', { init: false });
    initGitRepo(project);
    commitIn(project, 'fix: the dev server port is 5173 in the vite config for local work');
    fs.symlinkSync(checkout.root, path.join(project, '.hippo'), 'junction');
    const server = startServer();
    await initialize(server, { roots: {} });
    remember(server, 2, 'roots note identity');
    await answerRoots(server, 1, [project]);
    expect(toolResult(await server.reply(2)).isError).toBeUndefined();
    const origins = loadEveryTenantEntries(checkout.root).map((entry) => entry.originProject);
    expect(origins).toEqual([path.basename(project).toLowerCase()]);
  });

  it('builds the automatic hippo_context query from the project the client names', async () => {
    const project = makeStore('roots-context');
    initGitRepo(project.base);
    const file = path.join(project.base, 'deployment.txt');
    fs.writeFileSync(file, 'one\n');
    gitIn(project.base, 'add', 'deployment.txt');
    commitIn(project.base, 'init');
    fs.writeFileSync(file, 'one\ntwo\n');
    const rule = createMemory('Always run the smoke check', { pinned: true });
    writeEntriesTogether(project.root, [{ ...rule, originProject: '' }]);
    const server = startServer();
    await initialize(server, { roots: {} });
    remember(server, 2, 'deployment txt rollback note about the zebra rollout');
    remember(server, 3, 'unrelated kiwi pelican note');
    await answerRoots(server, 1, [project.base]);
    await server.reply(2);
    await server.reply(3);
    server.write(toolCall(4, 'hippo_context', {}));
    const text = toolResult(await server.reply(4)).content[0].text;
    expect(text).toContain('zebra rollout');
    expect(text).toContain('Always run the smoke check');
    expect(text).not.toContain('pelican');
  });
});
