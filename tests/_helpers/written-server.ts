// Starts the MCP server that hippo wrote into a tool's own file, as the file says, and asks it for one recall.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isJsonObject, isJsonString, type JsonObject, type JsonValue } from '../../src/base/util/json.js';
import { parseJsonc } from '../../src/surface/hooks-install/rules/jsonc.js';
import { HIPPO_BIN } from './hippo-bin.js';
import { waitFor } from './wait-for.js';

const WINDOWS = process.platform === 'win32';

/** Makes `dir` hold the `hippo` command that the written entry names, running this checkout's build. */
export function hippoOnPath(dir: string): void {
  const run = `"${process.execPath}" "${HIPPO_BIN}"`;
  fs.mkdirSync(dir, { recursive: true });
  if (WINDOWS) fs.writeFileSync(path.join(dir, 'hippo.cmd'), `@${run} %*\r\n`);
  else fs.writeFileSync(path.join(dir, 'hippo'), `#!/bin/sh\nexec ${run} "$@"\n`, { mode: 0o755 });
}

export interface WrittenServer {
  /** The tool's own file and the key of its server table. */
  readonly file: string;
  readonly key: string;
  /** The folder the tool starts its servers in, and the environment it gives them. */
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

const field = (value: JsonValue | undefined, name: string): JsonValue | undefined =>
  isJsonObject(value) ? value[name] : undefined;

const list = (value: JsonValue | undefined): JsonValue[] => (Array.isArray(value) ? value : []);

function launch(server: WrittenServer) {
  const entry = field(field(parseJsonc(fs.readFileSync(server.file, 'utf8')), server.key), 'hippo');
  const command = field(entry, 'command');
  if (!isJsonString(command)) throw new Error(`no hippo entry in ${server.file}`);
  const added = field(entry, 'env');
  const extra = Object.entries(isJsonObject(added) ? added : {}).map(([k, v]) => [k, String(v)]);
  const env = { ...server.env, ...Object.fromEntries(extra) };
  // Windows runs a .cmd file only through a shell.
  const args = list(field(entry, 'args')).filter(isJsonString);
  return spawn(command, args, { cwd: server.cwd, env, shell: WINDOWS });
}

/** The names of the tools the server lists, and the text its `hippo_recall` answers. */
export async function recallFromWrittenServer(server: WrittenServer, query: string) {
  const child = launch(server);
  const replies = new Map<number, JsonValue>();
  let buffer = '';
  let failed = '';
  child.on('error', (error) => (failed += error.message));
  child.stderr.on('data', (chunk: Buffer) => (failed += chunk.toString('utf8')));
  child.stdin.on('error', (error) => (failed += error.message));
  child.stdout.on('data', (chunk: Buffer) => {
    const lines = (buffer + chunk.toString('utf8')).split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines.filter((l) => l.trim())) {
      const reply = parseJsonc(line);
      replies.set(Number(field(reply, 'id')), field(reply, 'result') ?? reply ?? null);
    }
  });
  const ask = async (id: number, method: string, params: JsonObject): Promise<JsonValue | undefined> => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    await waitFor(() => replies.has(id) || child.exitCode !== null, { what: method, timeoutMs: 20_000 });
    if (!replies.has(id)) throw new Error(`the server gave no answer to ${method}: ${failed}`);
    return replies.get(id);
  };
  try {
    const clientInfo = { name: 'start-test', version: '1' };
    await ask(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo });
    const listed = list(field(await ask(2, 'tools/list', {}), 'tools'));
    const got = await ask(3, 'tools/call', { name: 'hippo_recall', arguments: { query } });
    return {
      tools: listed.map((tool) => String(field(tool, 'name'))),
      text: String(field(list(field(got, 'content'))[0], 'text')),
    };
  } finally {
    // Closed input stops the server itself; a kill on Windows would stop only the shell around it.
    child.stdin.end();
    const gone = () => child.exitCode !== null || child.signalCode !== null;
    await waitFor(gone, { what: 'the server to exit', timeoutMs: 20_000 }).finally(() => child.kill());
  }
}
