// `hippo hook`: install or remove one agent's hippo block and hooks.

import * as path from 'node:path';
import { cliGlobalRoot } from './cli-global.js';
import { guardFiles } from '../../infra/guards/guard-files.js';
import * as fs from 'node:fs';
import {
  checkUninstallable,
  forgetInstalledHooks,
  installJsonHooks,
  resolveJsonHookPaths,
  uninstallJsonHooks,
} from '../hooks-install/json-hooks.js';
import {
  installCodexWrapper,
  detectRealCodexPath,
  uninstallCodexWrapper,
} from '../hooks-install/codex-wrapper.js';
import { installOpencodePlugin, uninstallOpencodePlugin } from '../hooks-install/opencode.js';
import { writeFileAtomic } from '../../host/atomic-write.js';
import { printError } from './output.js';
import { boolFlag, type CommandContext } from './flag-values.js';
import {
  installCodexMemoryHooks,
  installCursorHooks,
  printLeftOutHooks,
  printMovedCodexExe,
  skipsUnderNpx,
  warnClaudeSettingsUnusable,
  RAISED_LIMITS_LINE,
} from './install-steps.js';
import {
  appendHookBlock,
  hookBlock,
  HOOK_MARKERS,
  HOOKS,
  hippoBlock,
  withoutHookBlock,
  type HookSpec,
} from '../hooks-install/instructions.js';
import { escapeRegex } from '../../base/util/escape.js';
import { fail } from './exit.js';
import { HOME_TARGETS, homeTarget } from './home-targets.js';

export function handleHook({ args, flags }: CommandContext): void | Promise<void> {
  const subcommand = args[0];
  const target = args[1];
  if (subcommand === 'list') return hookList();
  if (subcommand === 'install') return hookInstall(target, boolFlag(flags, 'force'));
  if (subcommand === 'uninstall') return hookUninstall(target);

  fail('Usage: hippo hook <install|uninstall|list> [target]');
}

// Cursor has no init row, so the AGENTS.md block is usually another agent's, and Cursor reads that
// one as it is.
function othersBlock(target: string, text: string): boolean {
  return target === 'cursor' && hippoBlock(text)?.owner !== 'cursor';
}

function hookList(): void {
  console.log('Available hooks:\n');
  for (const [name, hook] of Object.entries(HOOKS)) {
    console.log(`  ${name.padEnd(15)} -> ${hook.file} (${hook.description})`);
  }
  for (const target of HOME_TARGETS) console.log(target.listLine());
  console.log('\nUsage: hippo hook install <name>');
  console.log('       hippo hook uninstall <name>');
}

function failUnknownTarget(target: string | undefined): never {
  printError(`Unknown hook target: ${target ?? '(none)'}`);
  const available = [...Object.keys(HOOKS), ...HOME_TARGETS.map((t) => t.name)];
  fail(`   Available: ${available.join(', ')}`);
}

function hookInstall(target: string | undefined, force: boolean): void | Promise<void> {
  if (skipsUnderNpx('no hook was installed')) return;
  const home = target === undefined ? undefined : homeTarget(target);
  if (home) return home.install('', true);
  if (!target || !HOOKS[target]) {
    failUnknownTarget(target);
  }
  const hook = HOOKS[target];
  patchAgentFile(hook, target, force);

  if (force && (target === 'claude-code' || target === 'codex' || target === 'cursor')) {
    forgetInstalledHooks(target);
  }

  if (target === 'claude-code') {
    printClaudeHookInstall(installJsonHooks(target));
    return syncRuleChecks();
  } else if (target === 'opencode') {
    installOpencodeHook();
  } else if (target === 'codex') {
    installCodexMemoryHooks('');
    if (detectRealCodexPath()) {
      const result = installCodexWrapper();
      console.log(`Installed Codex session-end integration -> ${result.metadataPath}`);
      console.log(`   Wrapped detected Codex launcher at ${result.commandPath}`);
      printMovedCodexExe(result.backupPath, '   ');
    } else {
      console.log(
        'No codex launcher on PATH, so session-end capture was not set up; re-run once `codex` is on PATH.',
      );
    }
  } else if (target === 'cursor') {
    installCursorHooks('');
  }
}

/** Rule checks made before this install need the Stop entry now. */
async function syncRuleChecks(): Promise<void> {
  const { liveCheckIds, syncAfter } = await import('./guard-hook.js');
  await syncAfter(liveCheckIds());
}

function patchAgentFile(hook: HookSpec, target: string, force: boolean): void {
  const filepath = path.resolve(process.cwd(), hook.file);

  if (fs.existsSync(filepath)) {
    const existing = fs.readFileSync(filepath, 'utf8');
    const found = hippoBlock(existing);

    if (existing.includes(HOOK_MARKERS.start) && othersBlock(target, existing)) {
      console.log(`${hook.file} already has a hippo block, which Cursor reads; left it as is.`);
    } else if (found && !found.owner && !force) {
      console.log(
        `Left the edited hippo block in ${hook.file} as is; ` +
          `\`hippo hook install ${target} --force\` replaces it.`,
      );
    } else if (existing.includes(HOOK_MARKERS.start)) {
      const re = new RegExp(
        `${escapeRegex(HOOK_MARKERS.start)}[\\s\\S]*?${escapeRegex(HOOK_MARKERS.end)}`,
        'g',
      );
      const updated = existing.replace(re, () => hookBlock(hook, existing));
      writeFileAtomic(filepath, updated);
      console.log(`Updated Hippo hook in ${hook.file}`);
    } else {
      appendHookBlock(filepath, existing, hook);
      console.log(`Installed Hippo hook in ${hook.file} (appended)`);
    }
  } else {
    // Do not create an agent-instructions file (CLAUDE.md, AGENTS.md, etc.) in directories without
    // one, to avoid polluting cwd; the settings.json hook below is still installed for claude-code.
    console.log(`${hook.file} not found in ${process.cwd()} — skipping agent-instructions patch.`);
    console.log(
      `   Create ${hook.file} and re-run \`hippo hook install ${target}\` if you want the agent prompt.`,
    );
  }
}

function printClaudeHookInstall(result: ReturnType<typeof installJsonHooks>): void {
  warnClaudeSettingsUnusable(result, '');
  printLeftOutHooks(result, '');
  if (result.raisedLimits) console.log(RAISED_LIMITS_LINE);
  if (result.installedSessionEnd) {
    console.log(`Installed hippo session-end SessionEnd hook in ${result.target} settings`);
  }
  if (result.installedReplySave) {
    console.log(`Installed hippo session-end --turn Stop hook in ${result.target} settings`);
  }
  if (result.installedSessionStart) {
    console.log(`Installed hippo last-sleep SessionStart hook in ${result.target} settings`);
  }
  if (result.installedSessionRules) {
    console.log(`Installed hippo session-rules SessionStart hook in ${result.target} settings`);
  }
  if (result.installedUserPromptSubmit) {
    console.log(`Installed hippo pinned-inject UserPromptSubmit hook in ${result.target} settings`);
  }
  if (result.installedPreCompact) {
    console.log(`Installed hippo pre-compact PreCompact hook in ${result.target} settings`);
  }
  if (result.installedCompactResume) {
    console.log(
      `Installed hippo compact-resume SessionStart(compact) hook in ${result.target} settings`,
    );
  }
  if (result.installedPostCompact) {
    console.log(`Installed hippo post-compact PostCompact hook in ${result.target} settings`);
  }
  if (result.installedCaptureError) {
    console.log(
      `Installed hippo capture-error PostToolUseFailure hook in ${result.target} settings`,
    );
  }
  if (result.installedNoteWritten) {
    console.log(`Installed hippo note-written PostToolUse hook in ${result.target} settings`);
  }
  if (result.migratedFromStop) {
    console.log('Moved the old sleep hook from Stop to SessionEnd');
  }
  if (result.migratedSplitSessionEnd) {
    console.log(
      `Migrated split sleep+capture SessionEnd entries → single detached hippo session-end`,
    );
  } else if (result.migratedLegacySessionEnd) {
    console.log(`Migrated legacy SessionEnd entry to the new detached form`);
  }
}

function installOpencodeHook(): void {
  // opencode uses a TS plugin, not JSON hooks. See src/surface/hooks-install/rules/opencode.ts.
  const result = installOpencodePlugin();
  if (result.installed) {
    console.log(`Installed hippo opencode plugin at ${result.pluginPath}`);
  } else {
    console.log(`opencode plugin already up to date at ${result.pluginPath}`);
  }
  if (result.migratedLegacyHooks) {
    console.log(
      `Removed legacy Claude Code-style hooks block from opencode.json — opencode can now launch`,
    );
  }
  if (result.jsonRepairFailed) {
    console.log(
      `WARNING: opencode.json is unparseable; legacy hooks block could not be auto-removed. ` +
        `Fix the file manually.`,
    );
  }
}

function hookUninstall(target: string | undefined): void {
  const home = target === undefined ? undefined : homeTarget(target);
  if (home) return home.uninstall();
  if (!target || !HOOKS[target]) {
    failUnknownTarget(target);
  }
  unpatchAgentFile(HOOKS[target], target);

  if (target === 'claude-code') {
    guardFiles(cliGlobalRoot()).setEnabled(false);
    if (uninstallJsonHooks(target)) {
      console.log(`Removed hippo hooks from ${target} settings`);
    } else {
      warnClaudeSettingsUnusable(checkUninstallable(target), '', 'uninstall');
    }
  } else if (target === 'opencode') {
    if (uninstallOpencodePlugin()) {
      console.log(`Removed hippo opencode plugin (and any legacy hooks block from opencode.json)`);
    }
  } else if (target === 'codex') {
    if (uninstallJsonHooks('codex')) {
      console.log(
        `Removed hippo's Codex memory hooks from ${resolveJsonHookPaths('codex').settings}`,
      );
    }
    if (uninstallCodexWrapper()) {
      console.log('Removed Codex wrapper integration');
    }
  } else if (target === 'cursor') {
    if (uninstallJsonHooks(target)) {
      console.log(`Removed hippo's Cursor hooks from ${resolveJsonHookPaths(target).settings}`);
    }
    removeLegacyCursorRules();
  }
}

function unpatchAgentFile(hook: HookSpec, target: string): void {
  const filepath = path.resolve(process.cwd(), hook.file);
  if (!fs.existsSync(filepath)) {
    console.log(`${hook.file} not found, skipping agent-instructions uninstall.`);
    return;
  }
  const existing = fs.readFileSync(filepath, 'utf8');
  if (existing.includes(HOOK_MARKERS.start) && othersBlock(target, existing)) {
    const owner = hippoBlock(existing)?.owner;
    const whose = owner
      ? `hippo wrote it for ${owner}`
      : 'it has been edited, so hippo cannot tell whose it is';
    console.log(
      `Left the hippo block in ${hook.file}: ${whose}. Delete it by hand if no agent needs it.`,
    );
  } else if (existing.includes(HOOK_MARKERS.start)) {
    writeFileAtomic(filepath, withoutHookBlock(existing));
    console.log(`Removed Hippo hook from ${hook.file}`);
  } else {
    console.log(`No Hippo hook found in ${hook.file}.`);
  }
}

// Older hippo wrote Cursor's block to .cursorrules, creating the file when it was missing.
function removeLegacyCursorRules(): void {
  const legacy = path.resolve(process.cwd(), '.cursorrules');
  const old = fs.existsSync(legacy) ? fs.readFileSync(legacy, 'utf8') : '';
  if (old.includes(HOOK_MARKERS.start)) {
    const left = withoutHookBlock(old);
    if (left.trim()) writeFileAtomic(legacy, left);
    else fs.unlinkSync(legacy);
    console.log(
      left.trim()
        ? 'Removed the old Hippo hook from .cursorrules'
        : 'Deleted .cursorrules, which held only the old Hippo hook',
    );
  }
}
