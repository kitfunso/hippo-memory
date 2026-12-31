// `hippo setup`: detect the agent tools on this machine and wire each one.

import {
  installJsonHooks,
  resolveJsonHookPaths,
  saysPluginGivesHooks,
} from '../hooks-install/json-hooks.js';
import type { JsonHookTarget, ToolDetection } from '../hooks-install/rules/shared.js';
import { detectInstalledTools } from '../hooks-install/detect.js';
import {
  ensureCodexWrapperInstalled,
  repairCodexWrapperIfInstalled,
} from '../hooks-install/codex-wrapper.js';
import { installOpencodePlugin, resolveOpencodePluginPath } from '../hooks-install/opencode.js';
import { copilotPaths, installCopilot } from '../hooks-install/copilot.js';
import { importUserMemories } from '../../api/agent-memories.js';
import { cliSyncOptions, cliMachine } from './api-context.js';
import { boolFlag, type CommandContext } from './flag-values.js';
import { printAgentImport } from './print.js';
import {
  installCodexMemoryHooks,
  installCursorHooks,
  printLeftOutHooks,
  printMovedCodexExe,
  setupDailySchedule,
  skipsUnderNpx,
  warnClaudeSettingsUnusable,
  RAISED_LIMITS_LINE,
} from './install-steps.js';
import { printCopilotInstall } from './copilot-report.js';
import { homeTarget, installOrWarn } from './home-targets.js';
import { cliGlobalRoot } from './cli-global.js';
import { printReadableProjects } from './readable-projects.js';

function printMarkdownTools(tools: readonly ToolDetection[]): void {
  if (tools.length === 0) return;
  console.log('');
  console.log(
    'Markdown-only tools (no hook API — run `hippo hook install <name>` inside a project):',
  );
  for (const tool of tools) console.log(`  ${tool.name.padEnd(14)} ${tool.notes}`);
}

/** Returns the names of the tools whose files could not be written. */
function setupDetectedTools(
  tools: ReturnType<typeof detectInstalledTools>,
  forceAll: boolean,
  dryRun: boolean,
): string[] {
  const jsonTools = tools.filter((t) => t.kind === 'json-hook' && (t.detected || forceAll));
  const wrapperTools = tools.filter((t) => t.kind === 'wrapper' && (t.detected || forceAll));
  const skipped = tools.filter((t) => t.kind === 'json-hook' && !t.detected && !forceAll);
  const markdownTools = tools.filter((t) => t.kind === 'markdown-instruction' && t.detected);
  const mcpConfigTools = tools.filter((t) => t.kind === 'mcp-config');
  const pluginTools = tools.filter((t) => t.kind === 'plugin' && t.detected);

  const mcpConfigDetected = mcpConfigTools.some((tool) => tool.detected);
  if (jsonTools.length === 0 && !mcpConfigDetected && !forceAll) {
    console.log('No JSON-hook-capable tools detected (checked: claude-code, copilot, cursor).');
    console.log('Run with --all to install hooks anyway.');
  }

  const failed: string[] = [];
  const each = (
    tool: ToolDetection,
    setUp: (tool: ToolDetection, dryRun: boolean) => void,
  ): void => {
    if (!installOrWarn('setup', tool.name, () => setUp(tool, dryRun))) failed.push(tool.name);
  };
  for (const tool of jsonTools) each(tool, setupJsonTool);

  for (const tool of skipped) {
    console.log(`  ${tool.name.padEnd(14)} not detected at ${tool.configDir} -- skipping`);
  }

  for (const tool of mcpConfigTools) {
    if (tool.detected || forceAll) each(tool, setupMcpConfigTool);
    else console.log(`  ${tool.name.padEnd(14)} not detected at ${tool.configDir} -- skipping`);
  }

  for (const tool of wrapperTools) each(tool, setupWrapperTool);

  if (pluginTools.length > 0) {
    console.log('');
    console.log('Plugin-based tools (hook API via plugin, not JSON):');
    for (const tool of pluginTools) each(tool, setupPluginTool);
  }

  printMarkdownTools(markdownTools);
  return failed;
}

/** Whether setup writes to the tool; for the others it only prints what the user can run. */
const isWiredUp = (tool: ToolDetection): boolean =>
  tool.detected && tool.kind !== 'markdown-instruction' && tool.name !== 'openclaw';

function closingLine(dryRun: boolean, wiredUp: boolean, failed: readonly string[]): string {
  if (failed.length > 0) {
    return (
      `Not finished: ${failed.join(', ')}. The WARNING above says what to fix. ` +
      'Restart any other AI tool to activate its hooks.'
    );
  }
  if (dryRun) return 'Dry run: nothing was changed.';
  return wiredUp
    ? 'Done. Restart your AI tool to activate the hooks.'
    : 'Done. Found no AI tool that hippo setup can add hooks to.';
}

const RULE_PAGE_LINE =
  'One page of your own rules at the start of each session: hippo rules build (uses your Claude plan or key)';

// `hippo setup` -- one-shot configuration for every AI coding tool on the box.
// Detection and install logic live in src/surface/hooks-install/.

export async function handleSetup({ tenantId, flags }: CommandContext): Promise<void> {
  const dryRun = boolFlag(flags, 'dry-run');
  const forceAll = boolFlag(flags, 'all');
  const tools = detectInstalledTools();
  const globalRoot = cliGlobalRoot();

  console.log('Hippo setup -- configuring SessionEnd + SessionStart hooks');
  console.log('');

  const noHooks = skipsUnderNpx('setup added no hooks');
  const failed = noHooks ? [] : setupDetectedTools(tools, forceAll, dryRun);

  if (!boolFlag(flags, 'no-schedule')) {
    console.log('');
    if (dryRun) {
      console.log(`[dry-run] would install the machine-level daily runner around ${globalRoot}`);
    } else {
      setupDailySchedule(globalRoot);
    }
  }

  if (!boolFlag(flags, 'no-learn')) {
    console.log('');
    const imported = await importUserMemories(
      globalRoot,
      cliSyncOptions(tenantId, cliMachine(), { dryRun }),
    );
    printAgentImport(imported, dryRun ? '[dry-run] ' : '');
  }
  await printReadableProjects(globalRoot, tenantId);

  console.log('');
  if (!noHooks && !dryRun && tools.some((t) => t.detected && t.name === 'claude-code')) {
    console.log(RULE_PAGE_LINE);
  }
  if (!noHooks) console.log(closingLine(dryRun, forceAll || tools.some(isWiredUp), failed));
  // An install script reads the exit code only.
  if (failed.length > 0) process.exitCode = 1;
}

function setupCopilot(dryRun: boolean): void {
  const indent = `  ${'copilot'.padEnd(14)} `;
  if (!dryRun) return printCopilotInstall(installCopilot(), indent);
  const { hooks, mcpConfig, instructions, vscode } = copilotPaths();
  console.log(
    `[dry-run] would install hooks in ${hooks}, the MCP server in ${mcpConfig} ` +
      `and the hippo block in ${instructions}`,
  );
  for (const dir of vscode) {
    console.log(
      `[dry-run] would add the MCP server to ${dir.mcpConfig} and write ${dir.instructions}`,
    );
  }
}

function setupCursor(dryRun: boolean): void {
  const indent = `  ${'cursor'.padEnd(14)} `;
  const { settings } = resolveJsonHookPaths('cursor');
  if (dryRun) console.log(`[dry-run] would install hooks in ${settings}`);
  else installCursorHooks(indent);
  console.log(`${indent}for the agent block, run \`hippo hook install cursor\` inside a project`);
}

function setupMcpConfigTool(tool: ToolDetection, dryRun: boolean): void {
  const target = homeTarget(tool.name);
  if (target === undefined) throw new Error(`no home target named ${tool.name}`);
  if (dryRun) {
    const line = target.dryRunLine?.();
    if (line !== undefined) console.log(`[dry-run] ${line}`);
    return;
  }
  target.install(`  ${tool.name.padEnd(14)} `, true);
}

function setupJsonTool(tool: ToolDetection, dryRun: boolean): void {
  if (tool.name === 'copilot') return setupCopilot(dryRun);
  if (tool.name === 'cursor') return setupCursor(dryRun);
  // SAFETY: detectInstalledTools gives kind 'json-hook' only to claude-code, copilot and cursor
  // (detect.ts), and the last two returned above.
  const target = tool.name as JsonHookTarget;
  if (dryRun) {
    // Resolve the real settings path so the filename is right for each tool (claude-code ->
    // settings.json, opencode -> opencode.json).
    const { settings } = resolveJsonHookPaths(target);
    console.log(`[dry-run] would install hooks in ${settings}`);
    return;
  }
  if (saysPluginGivesHooks(`  ${tool.name.padEnd(14)} `)) return;
  const result = installJsonHooks(target);
  if (warnClaudeSettingsUnusable(result, `  ${tool.name.padEnd(14)} `)) return;
  const bits: string[] = [];
  if (result.installedSessionEnd) bits.push('SessionEnd (session-end)');
  if (result.installedReplySave) bits.push('Stop (session-end --turn)');
  if (result.installedSessionStart) bits.push('SessionStart');
  if (result.installedSessionRules) bits.push('SessionStart (session-rules)');
  if (result.installedUserPromptSubmit) bits.push('UserPromptSubmit (pinned-inject)');
  if (result.installedPreCompact) bits.push('PreCompact (pre-compact)');
  if (result.installedCompactResume) bits.push('SessionStart(compact) (compact-resume)');
  if (result.installedPostCompact) bits.push('PostCompact (post-compact)');
  if (result.installedCaptureError) bits.push('PostToolUseFailure (capture-error)');
  if (result.installedNoteWritten) bits.push('PostToolUse (note-written)');
  if (result.migratedFromStop) bits.push('migrated legacy Stop');
  if (result.migratedSplitSessionEnd) bits.push('migrated split SessionEnd → session-end');
  else if (result.migratedLegacySessionEnd) bits.push('migrated legacy SessionEnd');
  if (bits.length === 0 && !result.raisedLimits) {
    console.log(`  ${tool.name.padEnd(14)} already configured (${result.settingsPath})`);
  } else if (bits.length > 0) {
    console.log(`  ${tool.name.padEnd(14)} ${bits.join(', ')} -> ${result.settingsPath}`);
  }
  if (result.raisedLimits) console.log(`  ${tool.name.padEnd(14)} ${RAISED_LIMITS_LINE}`);
  printLeftOutHooks(result, `  ${tool.name.padEnd(14)} `);
}

function setupWrapperTool(tool: ToolDetection, dryRun: boolean): void {
  if (dryRun) {
    if (tool.name === 'codex') {
      console.log(
        `[dry-run] would install Codex memory hooks in ${resolveJsonHookPaths('codex').settings}`,
      );
    }
    console.log(`[dry-run] would wrap the detected ${tool.name} launcher in place`);
    return;
  }
  if (tool.name !== 'codex') return;
  installCodexMemoryHooks(`  ${tool.name.padEnd(14)} `);
  // Mends a wrapper whose hippo is gone; the repair leaves one that another present hippo runs.
  repairCodexWrapperIfInstalled();
  const result = ensureCodexWrapperInstalled();
  if (result.status === 'installed') {
    console.log(`  ${tool.name.padEnd(14)} wrapped launcher -> ${result.commandPath}`);
    printMovedCodexExe(result.backupPath, `  ${tool.name.padEnd(14)} `);
  } else if (result.status === 'already-installed') {
    const other = result.sharedHippoCliPath;
    const left =
      other === undefined
        ? ''
        : ` (left as it is: the hippo at ${other} wrapped it, and Codex starts through that one here too)`;
    console.log(`  ${tool.name.padEnd(14)} already wrapped -> ${result.commandPath}${left}`);
  } else if (result.status === 'foreign-metadata') {
    console.log(
      `  ${tool.name.padEnd(14)} left alone: ${result.metadataPath} was not written by hippo`,
    );
  } else {
    console.log(`  ${tool.name.padEnd(14)} not found on PATH -- skipping`);
  }
}

function setupPluginTool(tool: ToolDetection, dryRun: boolean): void {
  if (tool.name === 'hermes') {
    const target = homeTarget('hermes');
    if (target === undefined) throw new Error('no home target named hermes');
    if (dryRun) {
      const line = target.dryRunLine?.();
      if (line !== undefined) console.log(`  ${tool.name.padEnd(14)} [dry-run] ${line}`);
      return;
    }
    target.install(`  ${tool.name.padEnd(14)} `, true);
    return;
  }
  if (tool.name !== 'opencode') {
    console.log(`  ${tool.name.padEnd(14)} ${tool.notes}`);
    return;
  }
  if (dryRun) {
    console.log(
      `  ${tool.name.padEnd(14)} [dry-run] would install hippo plugin at ${resolveOpencodePluginPath()}`,
    );
    return;
  }
  const result = installOpencodePlugin();
  const bits: string[] = [];
  if (result.installed) bits.push('installed plugin');
  if (result.migratedLegacyHooks) bits.push('migrated legacy hooks block');
  if (result.jsonRepairFailed) bits.push('WARNING: opencode.json unparseable — manual fix needed');
  if (bits.length === 0) {
    console.log(`  ${tool.name.padEnd(14)} already configured (${result.pluginPath})`);
  } else {
    console.log(`  ${tool.name.padEnd(14)} ${bits.join(', ')} -> ${result.pluginPath}`);
  }
}
