// The stdio loop in process: stdin's listeners are captured and fed frames, stdout is read, and exit is stubbed.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, MockInstance } from 'vitest';
import { startStdioLoop } from '../../src/surface/mcp/stdio.js';
import { cliStdioHost, type CliStore } from '../../src/surface/cli/api-context.js';
import type { McpHost } from '../../src/surface/mcp/protocol.js';
import { log } from '../../src/base/util/log.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { captureWrites, fire, recordListeners, stubExit, type Listener } from '../_helpers/process-stubs.js';
import { makeRoot } from '../_helpers/make-root.js';
import { initStore, sqliteStore } from '../_helpers/env-global-opens.js';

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

  it('signs a card comment with the client name from initialize', async () => {
    const global = join(dir, 'global');
    initStore(global);
    const card = await sqliteStore(global).cards.create('default', { title: 'talk' });
    startStdioLoop(cliStdioHost());
    const call = { name: 'hippo_card_comment', arguments: { card_id: card.id, body: 'hi' } };
    feed(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'codex-mcp-client' } },
      }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: call }),
    );
    await vi.waitFor(() => expect(replies().map((r) => r.id)).toContain(2), { timeout: 15_000 });
    expect(replies().find((r) => r.id === 2)?.result?.content?.[0]?.text).toBe(
      `Posted comment 1 on card ${card.id} as codex-mcp-client.\n[hippo-posted card=${card.id} comment=1]`,
    );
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
