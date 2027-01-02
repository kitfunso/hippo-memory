// Which agent tools this machine has, read from their config folders; `hippo setup` picks its
// installs from it.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { processEnv } from '../../base/util/env.js';
import {
  claudeConfigDir,
  codexHomeDir,
  vscodeDataFolders,
  type Homes,
} from '../../base/util/agent-homes.js';
import { homeDir, processHomes } from '../../host/agent-homes.js';
import { hermesPluginPaths, isHermesPresent } from './hermes.js';
import { isMcpConfigHostPresent } from './mcp-config.js';
import { jsonHookPathsOn } from './rules/json-hooks.js';
import { MCP_CONFIG_HOSTS } from './rules/mcp-config.js';
import { copilotHomeDir, type ToolDetection } from './rules/shared.js';

/** Codex counts as installed only when its config folder exists: Codex itself refuses a
 * CODEX_HOME that is not a folder. */
export function isCodexPresent(home: string = homeDir()): boolean {
  return (
    fs.statSync(codexHomeDir(home, processEnv()), { throwIfNoEntry: false })?.isDirectory() === true
  );
}

/** Claude Code counts as installed when its config folder exists. */
export const isClaudeCodePresent = (): boolean =>
  fs.existsSync(claudeConfigDir(os.homedir(), processEnv()));

/** The VS Code User folders that exist; Stable and Insiders keep their own, and only an edition
 * the user has run has one. */
export function vscodeUserDirs(
  env: Readonly<Record<string, string | undefined>> = processEnv(),
  home: string = os.homedir(),
): string[] {
  return vscodeDataFolders({ env, home, platform: process.platform })
    .map((dir) => path.join(dir, 'User'))
    .filter((dir) => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true);
}

/** Copilot counts as installed only when its config folder or a VS Code User folder exists, so
 * setup never creates ~/.copilot on a machine with neither. */
export function isCopilotPresent(home: string = os.homedir()): boolean {
  return (
    fs
      .statSync(copilotHomeDir({ home, env: processEnv() }), { throwIfNoEntry: false })
      ?.isDirectory() === true || vscodeUserDirs(processEnv(), home).length > 0
  );
}

const COPILOT_NOTES =
  'hooks in hooks/hippo.json, the MCP server in mcp-config.json and a block in copilot-instructions.md; for VS ' +
  'Code, the server in each User mcp.json and prompts/hippo.instructions.md';

export function detectInstalledTools(): ToolDetection[] {
  const home = homeDir();
  const homes = processHomes();
  const exists = (...parts: string[]) => fs.existsSync(path.join(home, ...parts));
  return [
    ...detectClaudeToCodex(home, exists),
    ...detectCopilotToPi(exists),
    ...detectMcpConfigHosts(homes),
    detectHermes(homes),
  ];
}

type HomeHas = (...parts: string[]) => boolean;

/** Claude Code, the two plugin hosts and Codex, in setup's order. */
function detectClaudeToCodex(home: string, exists: HomeHas): ToolDetection[] {
  const claudeDir = claudeConfigDir(os.homedir(), processEnv());
  return [
    {
      name: 'claude-code',
      configDir: claudeDir,
      detected: isClaudeCodePresent(),
      kind: 'json-hook',
    },
    {
      name: 'opencode',
      configDir: '~/.config/opencode',
      detected: exists('.config', 'opencode'),
      kind: 'plugin',
      notes: 'installs a TS plugin at ~/.config/opencode/plugins/hippo.ts',
    },
    {
      name: 'openclaw',
      configDir: '~/.openclaw',
      detected: exists('.openclaw'),
      kind: 'plugin',
      notes: 'install via `openclaw plugins install hippo-memory`',
    },
    {
      name: 'codex',
      configDir: '~/.codex',
      detected: isCodexPresent(home),
      kind: 'wrapper',
      notes:
        'memory hooks in hooks.json, and wraps the detected codex launcher for session-end consolidation',
    },
  ];
}

/** Copilot, Cursor and Pi, in setup's order. */
function detectCopilotToPi(exists: HomeHas): ToolDetection[] {
  const cursorDir = path.dirname(jsonHookPathsOn('cursor', processHomes()).settings);
  return [
    {
      name: 'copilot',
      configDir: copilotHomeDir(processHomes()),
      detected: isCopilotPresent(),
      kind: 'json-hook',
      notes: COPILOT_NOTES,
    },
    {
      name: 'cursor',
      configDir: cursorDir,
      detected: fs.existsSync(cursorDir),
      kind: 'json-hook',
      notes: 'hooks in hooks.json; `hippo hook install cursor` also patches AGENTS.md in a project',
    },
    {
      name: 'pi',
      configDir: '~/.pi',
      detected: exists('.pi'),
      kind: 'markdown-instruction',
      notes: 'no hook API - patches AGENTS.md in the project',
    },
  ];
}

function detectMcpConfigHosts(homes: Homes): ToolDetection[] {
  return MCP_CONFIG_HOSTS.map((row) => ({
    name: row.name,
    configDir: row.dirs(homes)[0],
    detected: isMcpConfigHostPresent(row, homes),
    kind: 'mcp-config',
    notes: `the hippo MCP server in ${row.file(homes)}`,
  }));
}

function detectHermes(homes: Homes): ToolDetection {
  const { home, pluginDir } = hermesPluginPaths(homes);
  return {
    name: 'hermes',
    configDir: home,
    detected: isHermesPresent(homes),
    kind: 'plugin',
    notes: `copies the hippo memory provider to ${pluginDir}`,
  };
}
