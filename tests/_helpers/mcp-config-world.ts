// Temp homes and row helpers that the MCP config test files share.
import { beforeEach, afterEach, expect, vi } from 'vitest';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Homes } from '../../src/base/util/agent-homes.js';
import { parseJson, type JsonObject, type JsonValue } from '../../src/base/util/json.js';
import { installMcpConfigHost, uninstallMcpConfigHost } from '../../src/surface/hooks-install/mcp-config.js';
import {
  isMcpFailure,
  isMcpMaybeHippo,
  MCP_CONFIG_HOSTS,
  type McpConfigRow,
} from '../../src/surface/hooks-install/rules/mcp-config.js';
import { mcpInstallLines, mcpRemoveLines } from '../../src/surface/cli/mcp-config-report.js';

export const CMD = process.platform === 'win32' ? 'hippo.cmd' : 'hippo';
export const BOM = String.fromCodePoint(0xfeff);
export const TABLE = `[mcp_servers.hippo]\ncommand = "${CMD}"\nargs = ["mcp"]\n`;
export const tableWith = (eol: string): string => TABLE.replace(/\n/g, eol);
export const MAYBE_HIPPO_NPX_ARGS: [string, string[]][] = [
  ['npx -y hippo-memory mcp', ['-y', 'hippo-memory', 'mcp']],
  ['npx with a pinned version', ['-y', 'hippo-memory@3.16.0', 'mcp']],
  ['npx --versions hippo-memory mcp', ['--versions', 'hippo-memory', 'mcp']],
  ['npx --browser --loglevel silent', ['--browser', '--loglevel', 'silent', 'hippo-memory', 'mcp']],
  ['npx -p hippo-memory@3.16.0', ['-p', 'hippo-memory@3.16.0', 'hippo', 'mcp']],
  ['npx -y other-cli hippo-memory mcp', ['-y', 'other-cli', 'hippo-memory', 'mcp']],
];
export const MAYBE_HIPPO_NPX: [string, JsonObject][] = MAYBE_HIPPO_NPX_ARGS.map(([label, args]) => [
  label,
  { command: 'npx', args },
]);
export let home: string;
export let homes: Homes;

export function useMcpHome(): void {
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-mcp-hosts-'));
    homes = { home, env: {} };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    fs.rmSync(home, { recursive: true, force: true });
  });
}

export function rowNamed(name: string): McpConfigRow {
  const found = MCP_CONFIG_HOSTS.find((row) => row.name === name);
  if (found === undefined) throw new Error(`no MCP config row named ${name}`);
  return found;
}

export const fileOf = (name: string): string => rowNamed(name).file(homes);
export const install = (name: string) => installMcpConfigHost(rowNamed(name), homes);
export const uninstall = (name: string) => uninstallMcpConfigHost(rowNamed(name), homes);
export const read = (file: string): string => fs.readFileSync(file, 'utf8');
export const readJson = (file: string): JsonValue => parseJson(read(file).replace(/^﻿/, ''));

export function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

export function expectMaybeHippo(host: string, key: string, text: string, tableKey?: string): void {
  write(fileOf(host), text);
  const added = install(host);
  const removed = uninstall(host);
  const row = rowNamed(host);
  const expected =
    row.format.kind === 'json' ? { maybeHippo: key, tableKey: tableKey ?? row.format.host.key } : { maybeHippo: key };
  const head = `A server named ${JSON.stringify(key)} in ${added.file} may already run hippo; the file is left as it is`;
  const replace =
    row.format.kind === 'json'
      ? 'replace the entry with this '
      : 'update the "hippo" server under mcp_servers in place ';
  const verb = key === 'hippo' ? replace : 'add ';
  expect([added.status, removed.status, isMcpMaybeHippo(added.status), isMcpFailure(added.status)]).toEqual([
    expected,
    expected,
    true,
    false,
  ]);
  expect(mcpInstallLines(added.file, added.status, row, 'none')).toEqual([head]);
  expect(mcpInstallLines(added.file, added.status, row, 'hint')).toEqual([
    `${head}; if it does not, run \`hippo hook install ${host}\` to see the entry to paste`,
  ]);
  const snippet = mcpInstallLines(added.file, added.status, row, 'snippet');
  expect(snippet[0]).toContain(`${head}; if it does not, ${verb}`);
  if (tableKey !== undefined) expect(snippet[0]).toContain(`under "${tableKey}"`);
  expect(mcpRemoveLines(removed.file, removed.status, row)).toEqual([
    `Left ${JSON.stringify(key)} in ${removed.file}: it may run hippo via npx; ` +
      'check whether it starts hippo before removing it by hand',
  ]);
  expect(read(fileOf(host))).toBe(text);
}
