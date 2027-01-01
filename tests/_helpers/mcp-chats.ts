// An agent on hippo's MCP tools: one `hippo mcp` child, or one key on a server.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import type { JsonObject, JsonValue } from '../../src/base/util/json.js';
import type { ServerHandle } from '../../src/server.js';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import { createMemory } from './default-half-life-memory.js';
import { HIPPO_BIN } from './hippo-bin.js';
import { writeEntry } from './root-forms.js';
import { onHandle } from './test-session.js';

export interface ToolReply {
  readonly text: string;
  readonly refused: boolean;
}
export type ToolCaller = (tool: string, args?: JsonObject) => Promise<ToolReply>;

const DAY_MS = 86_400_000;
export const daysAgo = (days: number): string => new Date(Date.now() - days * DAY_MS).toISOString();

/** Strength under the line at which a sleep takes a memory out. */
export const faded = (): Partial<MemoryEntry> => ({
  created: daysAgo(2500),
  lastRetrieved: daysAgo(2500),
  halfLifeDays: 60,
});

let made = 0;
export function seedNote(root: string, content: string, fields: Partial<MemoryEntry> = {}): string {
  const id = `mem_note_${++made}`;
  writeEntry(root, { ...createMemory(content), id, originProject: 'alder', owner: 'ada', ...fields });
  return id;
}

export const mintKey = (root: string, role: 'member' | 'admin', ownerSubject: string): string =>
  onHandle(root, (db) => createApiKey(db, { tenantId: 'default', role, ownerSubject }).plaintext);

function replyOf(message: JsonValue): ToolReply {
  // SAFETY: both transports answer tools/call with this shape, or with an error that has a message.
  const { result, error } = message as {
    result?: { isError?: boolean; content: { text: string }[] };
    error?: { message: string };
  };
  if (result === undefined) throw new Error(`no tool result: ${error?.message}`);
  return { text: result.content.map(({ text }) => text).join('\n'), refused: result.isError === true };
}

const children: ChildProcessWithoutNullStreams[] = [];

/** One `hippo mcp` child, as an agent's host starts it in `cwd`. */
export function stdioChat(cwd: string, home: string): ToolCaller {
  const env = { ...process.env, HIPPO_HOME: home, HIPPO_SKIP_AUTO_INTEGRATIONS: '1' };
  const child = spawn(process.execPath, [HIPPO_BIN, 'mcp'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  children.push(child);
  const waiting = new Map<number, (message: JsonValue) => void>();
  let [out, id] = ['', 0];
  child.stdout.on('data', (chunk: Buffer) => {
    const lines = (out + chunk.toString('utf8')).split('\n');
    out = lines.pop() ?? '';
    for (const line of lines.filter((l) => l.trim() !== '')) {
      const message = JSON.parse(line);
      waiting.get(message.id)?.(message);
    }
  });
  return async (tool, args = {}) => {
    const mine = ++id;
    const answered = new Promise<JsonValue>((resolve) => waiting.set(mine, resolve));
    const rpc = { jsonrpc: '2.0', id: mine, method: 'tools/call', params: { name: tool, arguments: args } };
    child.stdin.write(`${JSON.stringify(rpc)}\n`);
    return replyOf(await answered);
  };
}

/** Ends every child, for an afterAll. */
export async function endChats(): Promise<void> {
  for (const child of children.splice(0)) {
    const gone = once(child, 'exit');
    child.stdin.end();
    await gone;
  }
}

/** An agent of `key` on the server, in project alder; `window` names its chat. */
export function httpChat(server: ServerHandle, key: string, window?: string): ToolCaller {
  return async (tool, args = {}) => {
    const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'x-hippo-project': 'alder' };
    const res = await fetch(`${server.url}/mcp`, {
      method: 'POST',
      headers: { ...headers, ...(window !== undefined && { 'x-hippo-window': window }) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
    });
    return replyOf(await res.json());
  };
}
