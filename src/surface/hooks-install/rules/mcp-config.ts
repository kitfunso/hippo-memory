import { isDeepStrictEqual } from 'node:util';
import * as path from 'node:path';
import { userHome, type Homes } from '../../../base/util/agent-homes.js';
import {
  type JsonValue,
  isJsonObjectLiteral,
  isJsonString,
  type JsonObject,
} from '../../../base/util/json.js';

export const MCP_KEY = 'hippo';
const HIPPO_PACKAGE_MENTION = /(?:^|[\s=/:])hippo-memory(?:$|[@/\s])/;
const BOM = '\uFEFF';

export interface McpConfigHost {
  readonly key: 'mcpServers' | 'servers' | 'mcp_servers' | 'context_servers';
  readonly altKey?: 'mcpServers';
  readonly subsetMatch?: true;
  /** Edit the text in place, so it comes back byte for byte; 'jsonc' also allows comments. */
  readonly edit?: 'json' | 'jsonc';
  seed?(): JsonObject;
  server(): JsonObject;
  readonly invalid?: {
    readonly when: (config: JsonObject) => boolean;
    readonly reason: string;
    /** Print the line to paste too, for a user who moves the entries by hand. */
    readonly paste?: true;
  };
}

export function hippoCommand(): string {
  return process.platform === 'win32' ? 'hippo.cmd' : 'hippo';
}

const stdioServer = (): JsonObject => ({ command: hippoCommand(), args: ['mcp'] });

const JUNIE_MCP: McpConfigHost = { key: 'mcpServers', server: stdioServer };
const ANTIGRAVITY_MCP: McpConfigHost = { key: 'mcpServers', server: stdioServer };
const CLINE_MCP: McpConfigHost = { key: 'mcpServers', edit: 'json', server: stdioServer };
const ZED_MCP: McpConfigHost = { key: 'context_servers', edit: 'jsonc', server: stdioServer };

// Warp can read its servers from any of these keys, so adding "mcpServers" beside one could hide them.
const WARP_OTHER_KEYS = ['mcp', 'servers', 'mcp_servers'];

const WARP_MCP: McpConfigHost = {
  key: 'mcpServers',
  edit: 'json',
  server: stdioServer,
  invalid: {
    when: (config) => WARP_OTHER_KEYS.some((key) => config[key] !== undefined),
    reason:
      'has an "mcp", "servers" or "mcp_servers" key, which Warp can read instead of "mcpServers"; ' +
      'move those servers under "mcpServers"',
    paste: true,
  },
};

const MUSE_CODE_MCP: McpConfigHost = {
  key: 'mcp_servers',
  altKey: 'mcpServers',
  seed: () => ({ schema_version: 1 }),
  server: () => ({ transport: 'stdio', command: hippoCommand(), args: ['mcp'], mode: 'optional' }),
  invalid: {
    when: (config) => config.schema_version === undefined,
    reason: 'has no "schema_version", which Muse Code needs; add "schema_version": 1',
  },
};

function hasKeysOf(entry: JsonObject, ours: JsonObject): boolean {
  const keys = Object.keys(entry);
  const ourKeys = Object.keys(ours);
  return keys.length === ourKeys.length && keys.every((key) => ourKeys.includes(key));
}

function isHipposServer(entry: JsonValue | undefined, host: McpConfigHost): boolean {
  if (!isJsonObjectLiteral(entry) || !('command' in entry) || !('args' in entry)) return false;
  const ours = host.server();
  if (host.subsetMatch !== true && !hasKeysOf(entry, ours)) return false;
  return Object.entries(entry).every(([key, value]) =>
    key === 'command'
      ? value === 'hippo' || value === 'hippo.cmd'
      : isDeepStrictEqual(value, ours[key]),
  );
}

function commandName(command: string): string {
  const base = command.split(/[\\/]/).pop() ?? '';
  return base.toLowerCase().replace(/\.(?:cmd|exe|ps1)$/, '');
}

export function runsHippoMcp(command: string, args: readonly string[]): boolean {
  return commandName(command) === 'hippo' && args.length === 1 && args[0] === 'mcp';
}

export function npxMentionsHippo(command: string, args: readonly string[]): boolean {
  return commandName(command) === 'npx' && args.some((arg) => HIPPO_PACKAGE_MENTION.test(arg));
}

function entryCommandAndArgs(
  entry: JsonValue | undefined,
): { readonly command: string; readonly args: readonly string[] } | null {
  if (!isJsonObjectLiteral(entry)) return null;
  const { command, args } = entry;
  if (!isJsonString(command) || !Array.isArray(args) || !args.every(isJsonString)) return null;
  return { command, args };
}

function entryRunsHippoMcp(entry: JsonValue | undefined): boolean {
  const pair = entryCommandAndArgs(entry);
  return pair !== null && runsHippoMcp(pair.command, pair.args);
}

function entryMayRunHippo(entry: JsonValue | undefined): boolean {
  const pair = entryCommandAndArgs(entry);
  return pair !== null && npxMentionsHippo(pair.command, pair.args);
}

export function mcpServerSnippet(host: McpConfigHost): string {
  return `"${MCP_KEY}": ${JSON.stringify(host.server())}`;
}

export interface McpConfig {
  readonly config: JsonObject;
  readonly key: McpConfigHost['key'];
  readonly servers: JsonObject;
}

export function hasConflictingServerKeys(config: JsonValue, host: McpConfigHost): boolean {
  return (
    isJsonObjectLiteral(config) &&
    host.altKey !== undefined &&
    config[host.key] !== undefined &&
    config[host.altKey] !== undefined
  );
}

export function mcpConfigOf(config: JsonValue, host: McpConfigHost): McpConfig | null {
  if (!isJsonObjectLiteral(config) || hasConflictingServerKeys(config, host)) return null;
  const hasAlt = host.altKey !== undefined && config[host.altKey] !== undefined;
  const key = hasAlt && host.altKey !== undefined ? host.altKey : host.key;
  if (config[key] === undefined) config[key] = {};
  const servers = config[key];
  return isJsonObjectLiteral(servers) ? { config, key, servers } : null;
}

export interface McpMaybeHippo {
  readonly maybeHippo: string;
  readonly tableKey?: McpConfigHost['key'];
}

export type McpMergeStatus =
  | 'added'
  | 'present'
  | 'kept'
  | 'user-owned'
  | 'unreadable'
  | 'invalid'
  | 'conflicting-keys'
  | McpMaybeHippo;

export function addHippoServer(
  read: McpConfig,
  host: McpConfigHost,
): Exclude<McpMergeStatus, 'unreadable' | 'invalid' | 'conflicting-keys'> {
  const existing = read.servers[MCP_KEY];
  if (existing !== undefined) {
    if (isHipposServer(existing, host)) return 'present';
    if (entryRunsHippoMcp(existing)) return 'kept';
    if (entryMayRunHippo(existing)) return { maybeHippo: MCP_KEY, tableKey: read.key };
    return 'user-owned';
  }
  if (Object.values(read.servers).some(entryRunsHippoMcp)) return 'kept';
  const maybe = Object.entries(read.servers).find(([, entry]) => entryMayRunHippo(entry));
  if (maybe !== undefined) return { maybeHippo: maybe[0], tableKey: read.key };
  read.servers[MCP_KEY] = host.server();
  return 'added';
}

export type McpRemoveStatus =
  | 'removed'
  | 'absent'
  | 'kept'
  | 'user-owned'
  | 'unreadable'
  | 'conflicting-keys'
  | McpMaybeHippo;

export function removeHippoServer(
  read: McpConfig,
  host: McpConfigHost,
): Exclude<McpRemoveStatus, 'unreadable' | 'conflicting-keys'> {
  const existing = read.servers[MCP_KEY];
  if (existing === undefined) {
    if (Object.values(read.servers).some(entryRunsHippoMcp)) return 'kept';
    const maybe = Object.entries(read.servers).find(([, entry]) => entryMayRunHippo(entry));
    return maybe !== undefined ? { maybeHippo: maybe[0], tableKey: read.key } : 'absent';
  }
  if (!isHipposServer(existing, host)) {
    if (entryRunsHippoMcp(existing)) return 'kept';
    return entryMayRunHippo(existing) ? { maybeHippo: MCP_KEY, tableKey: read.key } : 'user-owned';
  }
  delete read.servers[MCP_KEY];
  if (Object.keys(read.servers).length === 0) delete read.config[read.key];
  return 'removed';
}

export interface JsonTextStyle {
  readonly bom: boolean;
  readonly eol: string;
  readonly indent: string;
  readonly finalEol: boolean;
}

export function jsonTextStyle(text: string | null): JsonTextStyle {
  const source = text ?? '';
  return {
    bom: source.startsWith(BOM),
    eol: /\r?\n/.exec(source)?.[0] === '\r\n' ? '\r\n' : '\n',
    indent: /^[ \t]+(?=\S)/m.exec(source)?.[0] ?? '  ',
    finalEol: source.trim() === '' || /[\r\n]$/.test(source),
  };
}

export function jsonText(value: JsonValue, style: JsonTextStyle): string {
  const body = JSON.stringify(value, null, style.indent).replace(/\n/g, style.eol);
  return `${style.bom ? BOM : ''}${body}${style.finalEol ? style.eol : ''}`;
}

export interface McpFailure {
  readonly failed: string;
}

export function isMcpFailure(
  status: McpMergeStatus | McpRemoveStatus | McpFailure,
): status is McpFailure {
  return typeof status === 'object' && status !== null && 'failed' in status;
}

export function isMcpMaybeHippo(
  status: McpMergeStatus | McpRemoveStatus | McpFailure,
): status is McpMaybeHippo {
  return typeof status === 'object' && status !== null && 'maybeHippo' in status;
}

export type McpConfigFormat =
  | { readonly kind: 'json'; readonly host: McpConfigHost }
  | { readonly kind: 'toml-block' };

export interface McpConfigRow {
  readonly name: string;
  readonly label: string;
  readonly dirs: (homes: Homes) => string[];
  readonly file: (homes: Homes) => string;
  readonly format: McpConfigFormat;
}

function grokHome(homes: Homes): string {
  const set = homes.env.GROK_HOME;
  return set !== undefined && set.trim() !== '' ? set : path.join(userHome(homes), '.grok');
}

function museConfigDir(homes: Homes): string {
  return path.join(homes.env.XDG_CONFIG_HOME || path.join(userHome(homes), '.config'), 'muse');
}

export function zedConfigDir({ home, env }: Homes, platform = process.platform): string {
  const user = userHome({ home, env });
  if (platform === 'win32') {
    return path.join(env.APPDATA || path.join(user, 'AppData', 'Roaming'), 'Zed');
  }
  // Zed ignores XDG_CONFIG_HOME on macOS.
  const config = platform === 'darwin' ? undefined : env.XDG_CONFIG_HOME;
  return path.join(config || path.join(user, '.config'), 'zed');
}

export function warpDirs(homes: Homes, platform = process.platform): string[] {
  const user = userHome(homes);
  const dirs = [path.join(user, '.warp')];
  if (platform === 'win32') {
    const local = homes.env.LOCALAPPDATA || path.join(user, 'AppData', 'Local');
    dirs.push(path.join(local, 'warp', 'Warp'));
  }
  if (platform === 'linux') {
    const config = homes.env.XDG_CONFIG_HOME || path.join(user, '.config');
    dirs.push(path.join(config, 'warp-terminal'));
  }
  return dirs;
}

function clineDataDir(homes: Homes): string {
  const data = homes.env.CLINE_DATA_DIR?.trim();
  if (data) return data;
  const root = homes.env.CLINE_DIR?.trim() || path.join(userHome(homes), '.cline');
  return path.join(root, 'data');
}

function clineFile(homes: Homes): string {
  const set = homes.env.CLINE_MCP_SETTINGS_PATH?.trim();
  return set || path.join(clineDataDir(homes), 'settings', 'cline_mcp_settings.json');
}

export const MCP_CONFIG_HOSTS: readonly McpConfigRow[] = [
  {
    name: 'junie',
    label: 'Junie',
    dirs: (homes) => [path.join(userHome(homes), '.junie')],
    file: (homes) => path.join(userHome(homes), '.junie', 'mcp', 'mcp.json'),
    format: { kind: 'json', host: JUNIE_MCP },
  },
  {
    name: 'antigravity',
    label: 'Antigravity',
    dirs: (homes) => [
      path.join(userHome(homes), '.gemini', 'antigravity'),
      path.join(userHome(homes), '.gemini', 'antigravity-cli'),
    ],
    file: (homes) => path.join(userHome(homes), '.gemini', 'config', 'mcp_config.json'),
    format: { kind: 'json', host: ANTIGRAVITY_MCP },
  },
  {
    name: 'grok-build',
    label: 'Grok Build',
    dirs: (homes) => [grokHome(homes)],
    file: (homes) => path.join(grokHome(homes), 'config.toml'),
    format: { kind: 'toml-block' },
  },
  {
    name: 'muse-code',
    label: 'Muse Code',
    dirs: (homes) => [museConfigDir(homes)],
    file: (homes) => path.join(museConfigDir(homes), 'settings.json'),
    format: { kind: 'json', host: MUSE_CODE_MCP },
  },
  {
    name: 'zed',
    label: 'Zed',
    dirs: (homes) => [zedConfigDir(homes)],
    file: (homes) => path.join(zedConfigDir(homes), 'settings.json'),
    format: { kind: 'json', host: ZED_MCP },
  },
  {
    name: 'cline',
    label: 'Cline',
    dirs: (homes) => [clineDataDir(homes), path.dirname(clineFile(homes))],
    file: clineFile,
    format: { kind: 'json', host: CLINE_MCP },
  },
  {
    name: 'warp',
    label: 'Warp',
    dirs: (homes) => warpDirs(homes),
    file: (homes) => path.join(userHome(homes), '.warp', '.mcp.json'),
    format: { kind: 'json', host: WARP_MCP },
  },
];
