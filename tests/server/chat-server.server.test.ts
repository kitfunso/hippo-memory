// The chat server of `hippo connect`: loopback only, one path, and only for a key that connect.json holds now.
import { rmSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { basename } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as chat from '../../src/host/chat-connections.js';
import { cliStdioHost } from '../../src/surface/cli/api-context.js';
import { answersAs, serveChat, type ChatServer } from '../../src/surface/server/chat-server.js';
import { serveKeyed as serve } from '../_helpers/keyed-server.js';
import { boundPort } from '../_helpers/listen.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { waitFor } from '../_helpers/wait-for.js';

let home: string;
let key: string;
let running: ChatServer[];
let others: Server[];
let logged: string[];
const moveFunnel = vi.fn<(file: chat.ChatConnections) => boolean>();
const closeFunnel = vi.fn<(file: chat.ChatConnections) => boolean>();

const file = () => chat.readChatConnections(home)!;
const change = (patch: Partial<chat.ChatConnections>) =>
  chat.changeChatConnections(
    home,
    (now) => ({ port: 0, id: 'id-1', apps: {}, ...now, ...patch }),
    () => {},
  );
const alder = (over: Partial<chat.ChatConnection>) => change({ apps: { alder: { ...file().apps.alder!, ...over } } });
const start = async (): Promise<ChatServer | undefined> => {
  const server = await serveChat({ home, host: cliStdioHost(), moveFunnel, closeFunnel });
  if (server) running.push(server);
  return server;
};
/** A free port, or one that another program holds. */
async function portOf(kind: 'free' | 'taken'): Promise<number> {
  const other = createServer((_, res) => res.end('other'));
  const port = await boundPort(other.listen(0, '127.0.0.1'));
  if (kind === 'taken') others.push(other);
  else await new Promise((done) => other.close(done));
  return port;
}

async function send(given: string | undefined, method = 'tools/list', params = {}, path = '/mcp') {
  const headers = { 'content-type': 'application/json', ...(given && { authorization: `Bearer ${given}` }) };
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  const res = await fetch(`http://127.0.0.1:${file().port}${path}`, { method: 'POST', headers, body });
  return { status: res.status, text: await res.text() };
}
const tool = async (name: string, args: Record<string, string>) =>
  (await send(key, 'tools/call', { name, arguments: args })).text;

beforeEach(async () => {
  home = makeRoot('chat-server');
  vi.stubEnv('HIPPO_HOME', home);
  [running, others, logged] = [[], [], []];
  moveFunnel.mockReset().mockReturnValue(true);
  closeFunnel.mockReset().mockReturnValue(true);
  vi.spyOn(process.stderr, 'write').mockImplementation((line) => logged.push(String(line)) > 0);
  const made = chat.newChatKey();
  key = made.key;
  await change({ port: await portOf('free'), apps: { alder: { keys: [{ hash: made.keyHash }], projects: [] } } });
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const other of others) other.close();
  await Promise.all(running.map((server) => server.stop()));
});

describe('the chat server', () => {
  it('answers nobody without a key of connect.json: none, an unknown one, the key of hippo serve', async () => {
    await start();
    const api = await serve({ hippoRoot: home, port: 0 });
    try {
      for (const given of [undefined, 'hc_wrong', api.key, `hk_${'a'.repeat(30)}`]) {
        expect((await send(given)).status).toBe(401);
      }
      const theirs = await fetch(`${api.url}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${key}` } });
      expect(theirs.status).toBe(401);
    } finally {
      await api.stop();
    }
  });

  it('has one path on 127.0.0.1: any other is 404, also with the key, and GET is 405', async () => {
    expect((await start())!.address.address).toBe('127.0.0.1');
    for (const path of ['/', '/health', '/v1/memories', '/mcp/stream', '/mcp/', '//mcp']) {
      expect((await send(key, 'tools/list', {}, path)).status, path).toBe(404);
    }
    expect((await fetch(`http://127.0.0.1:${file().port}/mcp`)).status).toBe(405);
  });

  it('saves and finds a note as that app: a member of its tenant, never the admin of this PC', async () => {
    await start();
    expect(await tool('hippo_remember', { text: 'The fence at Birch Lane is green.' })).toContain('result');
    expect(await tool('hippo_recall', { query: 'fence' })).toContain('Birch Lane is green');
    await alder({ tenant: 'cedar' });
    expect(await tool('hippo_recall', { query: 'fence' })).not.toContain('Birch Lane is green');
  });

  it('gives the call the rights of that app and its picked projects, each with its own store', async () => {
    const [cedar, gone] = [makeStore('cedar'), makeStore('gone')];
    await alder({ projects: [cedar.root, gone.root] });
    rmSync(gone.base, { recursive: true });
    const handle = vi.spyOn(await import('../../src/surface/mcp/server.js'), 'handleMcpRequest');
    await start();
    expect((await send(key)).status).toBe(200);
    const ctx = handle.mock.calls[0]![1]!;
    expect(ctx).toMatchObject({ hippoRoot: home, tenantId: 'default', actor: 'chat-app:alder', role: 'member' });
    expect([ctx.stdio, ctx.hostAdmin, ctx.chatApp!.slug]).toEqual([undefined, undefined, 'alder']);
    const [first, second] = ctx.chatApp!.projects;
    expect([first!.name, first!.identity.root]).toEqual([basename(cedar.base), cedar.base]);
    await expect(second!.open()).rejects.toThrow('no store that an app may read');
  });

  it('refuses the next call after --off with no restart, and ends when no app is left', async () => {
    const server = (await start())!;
    expect((await send(key)).status).toBe(200);
    await change({ apps: { birch: { keys: [{ hash: chat.newChatKey().keyHash }], projects: [] } } });
    expect((await send(key)).status).toBe(401);
    await change({ apps: {} });
    await server.ended;
    await expect(send(key)).rejects.toThrow();
  });

  it('serves a connected app after 200 bad calls, and keeps them and every key out of the log', async () => {
    await start();
    const bad = await Promise.all(Array.from({ length: 200 }, (_, i) => send(`hc_bad-${i}`)));
    expect(new Set(bad.map((r) => r.status))).toEqual(new Set([401]));
    expect((await send(key)).status).toBe(200);
    expect(logged.filter((line) => /^.hippo. (warn|error)/.test(line)).length).toBeLessThan(2);
    expect(logged.join('')).not.toContain('hc_');
  });

  it('answers a refused caller before its body and then closes the connection', async () => {
    await start();
    const closed = new Promise<number | undefined>((done) => {
      let status: number | undefined;
      const req = request({ port: file().port, path: '/mcp', method: 'POST', headers: { 'content-length': '9000' } });
      req.on('response', (res) => (status = res.statusCode));
      req.on('error', () => {});
      req.on('close', () => done(status));
      req.write('{');
    });
    expect(await closed).toBe(401);
  });

  it('refuses a call whose app was taken out while its body was on the way', async () => {
    await start();
    const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
    const req = request({ port: file().port, path: '/mcp', method: 'POST', headers });
    const status = new Promise((done) => req.on('response', (res) => done(res.resume().statusCode)));
    req.write('{"jsonrpc":"2.0","id":1,');
    await new Promise((done) => setTimeout(done, 1_200));
    await change({ apps: { birch: file().apps.alder! } });
    req.end('"method":"tools/list"}');
    expect(await status).toBe(401);
  });

  it('leaves when the server of this file runs already', async () => {
    await start();
    expect(await start()).toBeUndefined();
    expect(await answersAs(file())).toBe(true);
    expect(await answersAs({ ...file(), id: 'id-2' })).toBe(false);
  });

  it('stops when another program has its port and an app uses the own address of the person', async () => {
    await change({ port: await portOf('taken') });
    await expect(start()).rejects.toThrow(
      /^Another program took port \d+\. Stop it, then run hippo connect <name> again\.$/,
    );
    await alder({ keys: [] });
    expect((await start())!.address.port).toBe(file().port);
  });

  it('takes a free port when it lost its own, and leads Funnel there once Tailscale answers', async () => {
    const lost = await portOf('taken');
    await change({ port: lost, funnel: lost });
    moveFunnel.mockReturnValue(false);
    const server = (await start())!;
    await waitFor(() => moveFunnel.mock.calls.length === 1, { what: 'the first try' });
    expect(file()).toMatchObject({ port: server.address.port, funnel: lost });
    expect(await start()).toBeUndefined();
    expect((await send(key)).status).toBe(200);
    // Stopped halfway: the next start still knows where Funnel led.
    await server.stop();
    moveFunnel.mockReturnValue(true);
    await start();
    await waitFor(() => file().funnel === file().port, { what: 'Funnel follows' });
    expect(moveFunnel.mock.lastCall![0]).toMatchObject({ funnel: lost, port: file().port });
  });

  it('ends and closes its Funnel when connect.json is deleted', async () => {
    await change({ funnel: file().port });
    const server = (await start())!;
    rmSync(chat.chatConnectionsPath(home));
    await server.ended;
    expect(closeFunnel).toHaveBeenCalledOnce();
  });
});
