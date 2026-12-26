import { isFileSystemError } from '../../base/util/expected-errors.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { processHomes } from '../../host/agent-homes.js';
import { CodexGoneError } from '../hooks-install/codex-wrapper.js';
import { installCopilot, uninstallCopilot } from '../hooks-install/copilot.js';
import { isCopilotPresent } from '../hooks-install/detect.js';
import {
  hermesPluginPaths,
  installHermes,
  isHermesPresent,
  uninstallHermes,
} from '../hooks-install/hermes.js';
import {
  installMcpConfigHost,
  isMcpConfigHostPresent,
  uninstallMcpConfigHost,
} from '../hooks-install/mcp-config.js';
import { MCP_CONFIG_HOSTS, type McpConfigRow } from '../hooks-install/rules/mcp-config.js';
import { printCopilotInstall, printCopilotUninstall, printCopilotWrote } from './copilot-report.js';
import { printHermesInstall, printHermesUninstall } from './hermes-report.js';
import { printError } from './output.js';
import { printMcpConfigInstall, printMcpConfigUninstall } from './mcp-config-report.js';

export interface HomeTarget {
  readonly name: string;
  readonly listLine: () => string;
  readonly dryRunLine?: () => string;
  readonly initPresent?: () => boolean;
  readonly install: (indent: string, explicit: boolean) => void;
  readonly uninstall: () => void;
}

const COPILOT_TARGET: HomeTarget = {
  name: 'copilot',
  listLine: () =>
    `  ${'copilot'.padEnd(15)} -> $COPILOT_HOME or ~/.copilot, and each VS Code User folder ` +
    '(GitHub Copilot: hooks, MCP server and instructions)',
  initPresent: () => isCopilotPresent(),
  install: (indent, explicit) => {
    const result = installCopilot();
    printCopilotInstall(result, indent);
    if (!explicit) printCopilotWrote(result, indent);
  },
  uninstall: () => printCopilotUninstall(uninstallCopilot()),
};

function mcpConfigTarget(row: McpConfigRow): HomeTarget {
  return {
    name: row.name,
    listLine: () =>
      `  ${row.name.padEnd(15)} -> ${row.file(processHomes())} (${row.label}: the hippo MCP server)`,
    dryRunLine: () => `would add the MCP server to ${row.file(processHomes())}`,
    initPresent: () => isMcpConfigHostPresent(row, processHomes()),
    install: (indent, explicit) =>
      printMcpConfigInstall(installMcpConfigHost(row, processHomes()), row, indent, explicit),
    uninstall: () => printMcpConfigUninstall(uninstallMcpConfigHost(row, processHomes()), row),
  };
}

const HERMES_TARGET: HomeTarget = {
  name: 'hermes',
  listLine: () =>
    `  ${'hermes'.padEnd(15)} -> ${hermesPluginPaths(processHomes()).pluginDir} ` +
    '(Hermes Agent: memory provider plugin)',
  dryRunLine: () =>
    `would copy the hippo memory provider to ${hermesPluginPaths(processHomes()).pluginDir}`,
  initPresent: () => isHermesPresent(processHomes()),
  install: (indent) => printHermesInstall(installHermes(processHomes()), indent),
  uninstall: () => printHermesUninstall(uninstallHermes(processHomes())),
};

export const HOME_TARGETS: readonly HomeTarget[] = [
  COPILOT_TARGET,
  ...MCP_CONFIG_HOSTS.map(mcpConfigTarget),
  HERMES_TARGET,
];

export function homeTarget(name: string): HomeTarget | undefined {
  return HOME_TARGETS.find((target) => target.name === name);
}

/** Runs one tool's install; a file that cannot be written costs that tool only, with one line that
 * says so. False when the install did not finish. */
export function installOrWarn(
  command: 'init' | 'setup',
  tool: string,
  install: () => void,
): boolean {
  try {
    install();
    return true;
  } catch (err) {
    if (!isFileSystemError(err) && !(err instanceof CodexGoneError)) throw err;
    printError(
      `WARNING: ${command} did not finish the ${tool} files, so some may be missing: ${errorMessage(err)}. ` +
        `Fix that, then run \`hippo hook install ${tool}\`.`,
    );
    log.debug(`${command} stopped at ${tool}`, errorFields(err));
    return false;
  }
}

export function installHomeTargetsForInit(indent: string): void {
  for (const target of HOME_TARGETS) {
    installOrWarn('init', target.name, () => {
      if (target.initPresent?.() === true) target.install(indent, false);
    });
  }
}
