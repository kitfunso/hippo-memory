// The stdio loop in process: stdin's listeners are captured and fed frames, stdout is read, and exit is stubbed.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, MockInstance } from 'vitest';
import { startStdioLoop } from '../../src/surface/mcp/stdio.js';
import { handleMcpRequest } from '../../src/surface/mcp/request.js';
import { cliStdioHost, type CliStore } from '../../src/surface/cli/api-context.js';
import type { McpHost } from '../../src/surface/mcp/protocol.js';
import { log } from '../../src/base/util/log.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { captureWrites, fire, recordListeners, stubExit, type Listener } from '../_helpers/process-stubs.js';
import type { JsonObject } from '../../src/base/util/json.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { replaceDetectedConflicts, writeEntry } from '../_helpers/root-forms.js';
import { MODERN, modernRequest } from '../_helpers/modern-mcp.js';

interface Reply {
  readonly id: number | string | null;
  readonly result?: {
    readonly tools?: ReadonlyArray<{ readonly name: string }>;
    readonly content?: ReadonlyArray<{ readonly text: string }>;
  };
  readonly error?: { readonly code: number; readonly message: string };
}

let dir: string;
let stdin: Map<string, Listener[]>;
let written: string[];
let exit: MockInstance;

beforeEach(() => {
  dir = makeRoot('mcp-stdio', { init: false });
  mkdirSync(join(dir, 'project'));
  vi.stubEnv('HIPPO_HOME', join(dir, 'global'));
  // A cwd under the temp dir has no project store above it, so the first tool call creates the global store.
  vi.spyOn(process, 'cwd').mockReturnValue(join(dir, 'project'));
  stdin = recordListeners(process.stdin, 'on');
  recordListeners(process.stdout, 'on');
  recordListeners(process, 'on');
  written = captureWrites(process.stdout);
  captureWrites(process.stderr);
  exit = stubExit();
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

function feed(...frames: string[]): void {
  fire(stdin, 'data', Buffer.from(frames.map((f) => f + '\n').join(''), 'utf8'));
}

function replies(): Reply[] {
  return written.map((line): Reply => JSON.parse(line));
}

describe('startStdioLoop, in process', () => {
  it('answers bad frames, lists tools, saves a remembered row in a new global store, and exits 0 once stdin ends', async () => {
    startStdioLoop(cliStdioHost());
    feed(
      'not json',
      JSON.stringify({ jsonrpc: '2.0', id: 1 }),
      JSON.stringify({ jsonrpc: '2.0' }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'hippo_remember', arguments: { text: 'the staging queue drains at midnight' } },
      }),
    );
    await vi.waitFor(() => expect(replies().map((r) => r.id)).toContain(3), { timeout: 15_000 });

    const byId = new Map(replies().map((r) => [r.id, r]));
    expect(byId.get(null)).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    expect(byId.get(1)?.error?.code).toBe(-32600);
    expect(byId.get(2)?.result?.tools?.map((t) => t.name)).toContain('hippo_remember');
    expect(byId.get(3)?.error).toBeUndefined();
    expect(replies()).toHaveLength(4);

    const db = openHippoDb(join(dir, 'global'));
    try {
      expect((db.prepare('SELECT COUNT(*) AS n FROM memories').get() as { n: number }).n).toBe(1);
      expect((db.prepare('SELECT content FROM memories').get() as { content: string }).content).toBe(
        'the staging queue drains at midnight',
      );
    } finally {
      closeHippoDb(db);
    }

    fire(stdin, 'end');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  });

  it('serves a client that speaks only 2026-07-28, and refuses a request it cannot run', async () => {
    startStdioLoop(cliStdioHost());
    const ask = async (...requests: { id: number; params: object }[]) => {
      feed(...requests.map((r) => JSON.stringify(r)));
      await vi.waitFor(
        () => expect(replies().map((r) => r.id)).toEqual(expect.arrayContaining(requests.map((r) => r.id))),
        { timeout: 15_000 },
      );
      return requests.map((r) => replies().find((reply) => reply.id === r.id));
    };
    const call = (id: number, name: string, args: Record<string, string>) =>
      modernRequest(id, 'tools/call', { name, arguments: args });

    const [found, saved] = await ask(
      modernRequest(1, 'server/discover'),
      call(2, 'hippo_remember', { text: 'the staging queue drains at midnight' }),
    );
    expect(found?.result).toMatchObject({
      resultType: 'complete',
      supportedVersions: expect.arrayContaining([MODERN]),
    });
    expect(saved?.result).toMatchObject({ resultType: 'complete' });
    const [recalled, later, bare] = await ask(
      call(3, 'hippo_recall', { query: 'staging queue' }),
      modernRequest(4, 'tools/list', {}, {}, '2099-01-01'),
      {
        ...modernRequest(5, 'tools/list'),
        params: { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN } },
      },
    );
    expect(recalled?.result?.content?.[0]?.text).toContain('drains at midnight');
    expect(later?.error).toMatchObject({ code: -32022, data: { requested: '2099-01-01' } });
    expect(bare?.error?.code).toBe(-32602);
  });

  async function callTool(name: string, args: JsonObject): Promise<Reply | undefined> {
    const nth = replies().length;
    feed(JSON.stringify({ jsonrpc: '2.0', id: nth, method: 'tools/call', params: { name, arguments: args } }));
    await vi.waitFor(() => expect(replies()).toHaveLength(nth + 1), { timeout: 15_000 });
    return replies()[nth];
  }

  it('says that a note went to the global store when the folder has none, and not for a project store', async () => {
    startStdioLoop(cliStdioHost());
    const outside = await callTool('hippo_remember', { text: 'the API runs on port 4100' });
    expect(outside?.result?.content?.[0]?.text).toContain('Saved in the global store, so every project sees it.');

    vi.spyOn(process, 'cwd').mockReturnValue(makeStore('mcp-stdio-project').base);
    const inside = await callTool('hippo_remember', { text: 'the API runs on port 4200' });
    expect(inside?.result?.content?.[0]?.text).toMatch(/^Remembered \[[^\n]+$/);
  });

  it('tells this machine user what is wrong with config.json, and how to mend it', async () => {
    const { base, root } = makeStore('mcp-stdio-config');
    vi.spyOn(process, 'cwd').mockReturnValue(base);
    writeFileSync(join(root, 'config.json'), '{ "defaultHalfLifeDays": 7, }');

    startStdioLoop(cliStdioHost());
    const reply = await callTool('hippo_recall', { query: 'anything' });
    expect(reply?.error?.message).toContain('config.json could not be loaded');
    expect(reply?.error?.message).toContain('Fix the file or delete it to use the defaults.');
  });

  it('shows the two texts of a conflict, but no text of a restricted scope', async () => {
    const { base, root } = makeStore('mcp-stdio-conflict');
    vi.spyOn(process, 'cwd').mockReturnValue(base);
    const [always, never, hidden] = [
      createMemory('always rotate the deploy key'),
      createMemory(`never rotate the deploy key ${'x'.repeat(300)}`),
      createMemory('the private note on the deploy key', { scope: 'slack:private:ops' }),
    ];
    for (const entry of [always, never, hidden]) writeEntry(root, entry);
    replaceDetectedConflicts(root, [
      { memoryAId: always.id, memoryBId: never.id, reason: 'always/never', score: 0.9 },
      { memoryAId: always.id, memoryBId: hidden.id, reason: 'always/private', score: 0.8 },
    ]);
    startStdioLoop(cliStdioHost());

    const text = (await callTool('hippo_conflicts', {}))?.result?.content?.[0]?.text ?? '';
    expect(text).toContain(`\n  ${always.id}: always rotate the deploy key`);
    expect(text).toMatch(new RegExp(`\\n {2}${never.id}: never rotate the deploy key x+… \\(\\w+\\)(\\n|$)`));
    expect(text).toContain(hidden.id);
    expect(text).not.toContain('the private note');
  });

  it('takes null for an optional argument as not given, and refuses it for a required one', async () => {
    startStdioLoop(cliStdioHost());
    const saved = await callTool('hippo_remember', { text: 'the deploy runs at 6', tag: null, personal: null });
    expect(saved?.result?.content?.[0]?.text).toContain('Remembered [');

    const refused = await callTool('hippo_remember', { text: null });
    expect(refused?.result?.content?.[0]?.text).toContain('text must be a string (got null)');
  });

  it('assembles a frame that arrives over many chunks, newline-delimited or Content-Length', async () => {
    startStdioLoop(cliStdioHost());
    const list = (id: number): string => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list' });
    const dribble = (text: string, size: number): void => {
      const bytes = Buffer.from(text);
      for (let i = 0; i < bytes.length; i += size) fire(stdin, 'data', bytes.subarray(i, i + size));
    };
    const ids = (): Array<Reply['id']> => replies().map((r) => r.id);

    dribble(`${list(1)}\n`, 3);
    await vi.waitFor(() => expect(ids()).toEqual([1]), { timeout: 15_000 });

    const body = list(2);
    dribble(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, 4);
    await vi.waitFor(() => expect(ids()).toContain(2), { timeout: 15_000 });

    // Two frames split mid-way across one chunk boundary each still come out in order.
    dribble(`${list(3)}\n${list(4)}\n`, 17);
    await vi.waitFor(() => expect(ids()).toContain(4), { timeout: 15_000 });
    expect(ids().filter((id) => id === 3 || id === 4)).toEqual([3, 4]);
  });

  it.each([
    ['EPIPE', 0],
    ['ECONNRESET', 0],
    ['EIO', 1],
  ])('after a write to stdout fails with %s it exits %i', async (code, status) => {
    const stdout = recordListeners(process.stdout, 'on');
    startStdioLoop(cliStdioHost());
    fire(stdout, 'error', Object.assign(new Error(`write ${code}`), { code }));
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(status));
  });

  it('names how many handed-off tasks were still running when the drain bound ended', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const real = cliStdioHost();
    const host: McpHost<CliStore> = { runFrame: (signal, run) => real.runFrame(signal, run), settle: async () => 2 };
    startStdioLoop(host);
    fire(stdin, 'end');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(warn).toHaveBeenCalledWith(
      'mcp: 2 handed-off task(s), such as an embed, still running 5000 ms after stdin closed',
      { left: 2 },
    );
  });
});

describe('handshake', () => {
  it.each([
    ['2025-11-25', '2025-11-25'],
    ['2025-06-18', '2025-06-18'],
    ['2025-03-26', '2024-11-05'],
    ['2024-11-05', '2024-11-05'],
    ['2023-01-01', '2024-11-05'],
    ['2026-07-28', '2025-11-25'],
    ['latest', '2024-11-05'],
    [undefined, '2024-11-05'],
  ])('answers an offer of %s with %s', async (offered, answered) => {
    const params: Record<string, string> = offered === undefined ? {} : { protocolVersion: offered };
    const reply = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params }, undefined);
    expect(reply?.result).toMatchObject({ protocolVersion: answered });
  });

  it('answers ping with an empty result', async () => {
    const reply = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'ping' }, undefined);
    expect(reply).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
  });
});
