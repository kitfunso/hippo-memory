/** Hook install and removal rules for AI coding tools, on parsed settings: Claude Code gets a
 * JSON `hooks` block in settings.json with older forms migrated, Codex and Cursor an appended one,
 * Copilot a whole file; surface/hooks-install does the reads and writes. */

import * as path from 'node:path';
import { type JsonHookTarget, copilotHooksFile } from './shared.js';
import {
  HIPPO_DIR,
  claudeConfigDir,
  codexHomeDir,
  userHome,
  type Homes,
} from '../../../base/util/agent-homes.js';
import { type JsonValue, isJsonObjectLiteral, type JsonObject } from '../../../base/util/json.js';
import {
  keptHippoHandlers,
  planClaudeCodeHooks,
  uninstallClaudeCodeHooks,
} from './claude-hooks.js';
import { planCodexHooks, uninstallCodexHooks } from './codex-hooks.js';
import { planCursorHooks, uninstallCursorHooks } from './cursor-hooks.js';
import { nothingInstalled, type HookInstallPlan } from './install-plan.js';
import { copilotHooksTable } from './copilot.js';

/** A target's hook settings file, the log its SessionEnd hook writes, and the tool's display
 * name. */
export interface JsonHookPaths {
  settings: string;
  logFile: string;
  display: string;
}

/** What installJsonHooks wrote, migrated or left alone in one target's settings file. */
export interface InstallResult {
  target: JsonHookTarget;
  settingsPath: string;
  installedSessionEnd: boolean;
  /** Stop -> `hippo session-end --turn` (saves what you typed once a reply ends). */
  installedReplySave: boolean;
  installedSessionStart: boolean;
  /** SessionStart -> `hippo session-rules` (sends the rules you stated). */
  installedSessionRules: boolean;
  installedUserPromptSubmit: boolean;
  installedPreCompact: boolean;
  installedCompactResume: boolean;
  /** PostCompact -> `hippo post-compact` (saves the summary's memories, tells the user how
   * many). */
  installedPostCompact: boolean;
  /** PostToolUseFailure -> `hippo capture-error` (failed tool calls become error memories). */
  installedCaptureError: boolean;
  /** PostToolUse -> `hippo note-written` (a memory note Claude Code writes is imported at once). */
  installedNoteWritten: boolean;
  /** StopFailure -> `hippo stop-failure` (marks a session that stopped at a limit). */
  installedStopFailure: boolean;
  /** The version of a Claude Code too old for that hook, which the install then left out. */
  claudeTooOld: string | null;
  migratedPinnedInjectRecent: boolean;
  migratedFromStop: boolean;
  migratedLegacySessionEnd: boolean;
  migratedSplitSessionEnd: boolean;
  /** A hippo hook had the time limit an earlier hippo wrote, and has the new one now. */
  raisedLimits: boolean;
  /** Hippo hooks the user removed after an earlier install, which this install did not add back. */
  leftOut: readonly string[];
  /** The file exists but is not JSON hippo can merge into, so it was left untouched. */
  invalidJson: boolean;
}

/** The paths for `target` under the machine's home folder; reads and writes nothing. */
export function jsonHookPathsOn(target: JsonHookTarget, homes: Homes): JsonHookPaths {
  const home = userHome(homes);
  const logsDir = path.join(home, HIPPO_DIR, 'logs');
  switch (target) {
    case 'claude-code':
      return {
        settings: path.join(claudeConfigDir(homes.home, homes.env), 'settings.json'),
        logFile: path.join(logsDir, 'claude-code-sleep.log'),
        display: 'Claude Code',
      };
    case 'codex':
      return {
        settings: path.join(codexHomeDir(home, homes.env), 'hooks.json'),
        logFile: path.join(logsDir, 'codex-sleep.log'),
        display: 'Codex',
      };
    case 'copilot':
      return {
        settings: copilotHooksFile(homes),
        logFile: path.join(logsDir, 'copilot-sleep.log'),
        display: 'Copilot',
      };
    case 'cursor':
      return {
        settings: path.join(homes.home, '.cursor', 'hooks.json'),
        logFile: path.join(logsDir, 'cursor-sleep.log'),
        display: 'Cursor',
      };
  }
}

/** A settings file's text as hippo writes it, so an install can tell an unchanged file from one
 * it must write. */
export function settingsText(settings: JsonValue): string {
  return JSON.stringify(settings, null, 2) + '\n';
}

/** Hippo owns this whole file, so install writes the full table and a second install changes no
 * byte. */
export function planCopilotHooks(settingsPath: string, current: string | null): HookInstallPlan {
  const result = nothingInstalled('copilot', settingsPath);
  const table = copilotHooksTable();
  if (current === settingsText(table)) return { result, write: null, present: [] };
  return {
    result: {
      ...result,
      installedSessionStart: true,
      installedCaptureError: true,
      installedPreCompact: true,
      installedSessionEnd: true,
    },
    write: table,
    present: [],
  };
}

/** A target's paths plus where the compaction hooks log (`compactLog`) and where the note hook does
 * (`noteLog`). */
type JsonHookLogs = Pick<JsonHookPaths, 'settings' | 'logFile'> & {
  readonly compactLog: string;
  readonly noteLog: string;
  readonly claudeVersion?: () => string | null;
};

/** Adds hippo's hooks to parsed settings, which it edits in place, and migrates older hippo
 * entries; `settings` is undefined for a file that is not JSON, which stays untouched. A hook
 * whose marker is in `recorded` and that the file lacks was removed by the user, so it stays out. */
export function planJsonHooks(
  target: Exclude<JsonHookTarget, 'copilot'>,
  paths: JsonHookLogs,
  settings: JsonValue | undefined,
  recorded: ReadonlySet<string>,
): HookInstallPlan {
  const invalid = {
    result: { ...nothingInstalled(target, paths.settings), invalidJson: true },
    write: null,
    present: [],
  };
  if (target === 'cursor') return planCursorHooks(paths.settings, settings, recorded);
  if (settings === undefined) return invalid;
  if (target === 'codex') return planCodexHooks(paths.settings, settings, recorded);
  if (!isJsonObjectLiteral(settings)) return invalid;
  const { compactLog, noteLog, claudeVersion } = paths;
  const claude = { settingsPath: paths.settings, logFile: paths.logFile, claudeVersion };
  return planClaudeCodeHooks(settings, { ...claude, compactLog, noteLog }, recorded);
}

/** What uninstall does to parsed settings, edited in place: the settings to write (null when
 * nothing changed) and, for Claude Code, the kept handlers that still name a hippo command. */
export interface HookRemovalPlan {
  readonly write: JsonObject | null;
  readonly kept: readonly string[];
}

const REMOVERS = {
  'claude-code': uninstallClaudeCodeHooks,
  codex: uninstallCodexHooks,
  cursor: uninstallCursorHooks,
} as const;

/** Removes hippo's own hook handlers and keeps every other handler. */
export function planHookRemoval(
  target: Exclude<JsonHookTarget, 'copilot'>,
  settings: JsonValue,
): HookRemovalPlan {
  if (!isJsonObjectLiteral(settings) || !isJsonObjectLiteral(settings.hooks)) {
    return { write: null, kept: [] };
  }
  const hooks = settings.hooks;
  const changed = REMOVERS[target](hooks);
  const kept = target === 'claude-code' ? keptHippoHandlers(hooks) : [];
  if (!changed) return { write: null, kept };
  // Cursor's file always has a hooks object.
  if (target !== 'cursor' && Object.keys(hooks).length === 0) delete settings.hooks;
  return { write: settings, kept };
}

/** False for settings uninstall cannot edit: not a JSON object (undefined when the text did not
 * parse), or a `hooks` that is not one. */
export function canEditHooks(settings: JsonValue | undefined): boolean {
  return (
    isJsonObjectLiteral(settings) &&
    (settings.hooks === undefined || isJsonObjectLiteral(settings.hooks))
  );
}
