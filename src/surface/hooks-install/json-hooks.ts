// Reads and writes each tool's hook settings file; what changes in it is rules/json-hooks.ts.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { removeFile, writeFileAtomic } from '../../host/atomic-write.js';
import { type JsonValue, isJsonObjectLiteral, isJsonString } from '../../base/util/json.js';
import { readJsonFile, tryReadJsonFile } from '../../host/json-file.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { processHomes } from '../../host/agent-homes.js';
import {
  canEditHooks,
  jsonHookPathsOn,
  planCopilotHooks,
  planHookRemoval,
  planJsonHooks,
  settingsText,
  type InstallResult,
  type JsonHookPaths,
} from './rules/json-hooks.js';
import {
  defaultNoteWrittenLogPath,
  defaultPreCompactLogPath,
  installedHooksPathOn,
  sleepLogPathOn,
  type JsonHookTarget,
} from './rules/shared.js';

// What a caller of the installer names beside it: the reminder Codex needs before it runs a new hook.
export { CODEX_TRUST_LINE } from './rules/shared.js';

/** The paths for `target` under this process's home folder; reads and writes nothing. */
export function resolveJsonHookPaths(target: JsonHookTarget): JsonHookPaths {
  return jsonHookPathsOn(target, processHomes());
}

/** The log the SessionStart hook reads when a caller passes no --path. */
export function defaultSleepLogPath(): string {
  return sleepLogPathOn(processHomes());
}

/** Swaps the file in with one rename, so a crash mid-write cannot leave a truncated
 * settings.json that Claude Code cannot parse. */
export function writeSettingsFile(file: string, settings: JsonValue): void {
  writeFileAtomic(file, settingsText(settings));
}

/** Parsed settings, `{}` for a missing file, or undefined for one that is not JSON. */
function readSettings(file: string): JsonValue | undefined {
  return fs.existsSync(file) ? tryReadJsonFile(file) : {};
}

/** Whether Claude Code settings turn the hippo plugin on; Claude Code keeps `false` for one turned
 * off. */
export function hippoPluginIsOn(settings: JsonValue | null | undefined): boolean {
  const plugins = isJsonObjectLiteral(settings) ? settings['enabledPlugins'] : undefined;
  return (
    isJsonObjectLiteral(plugins) &&
    Object.entries(plugins).some(([name, on]) => name.startsWith('hippo-memory@') && on === true)
  );
}

/** For init and setup: Claude Code runs the plugin's hooks and those of its settings.json, so both
 * sets would do each step twice. An explicit `hippo hook install` still installs. */
export function saysPluginGivesHooks(indent: string): boolean {
  if (!hippoPluginIsOn(readSettings(resolveJsonHookPaths('claude-code').settings))) return false;
  console.log(
    `${indent}The hippo plugin is on in Claude Code and gives the same hooks, so none were added. ` +
      'If the plugin is old, run `claude plugin update hippo-memory@hippo-memory`. ' +
      'If it is not installed, run `hippo hook install claude-code`.',
  );
  return true;
}

/** Each settings file path with the markers of the hippo hooks installed there. */
type InstalledHooks = Map<string, string[]>;

/** The record of installed hooks; a missing or malformed file reads as empty. */
function readInstalledHooks(): InstalledHooks {
  const file = installedHooksPathOn(processHomes());
  if (!fs.existsSync(file)) return new Map();
  const parsed = tryReadJsonFile(file);
  if (!isJsonObjectLiteral(parsed)) {
    log.warn(`${file} is not a JSON object, so hippo reads it as empty`);
    return new Map();
  }
  return new Map(
    Object.entries(parsed).flatMap(([settingsPath, markers]) =>
      Array.isArray(markers) ? [[settingsPath, markers.filter(isJsonString)]] : [],
    ),
  );
}

/** A record that cannot be saved costs only a hook the user removed coming back, so it warns. */
function saveInstalledHooks(record: InstalledHooks): void {
  const file = installedHooksPathOn(processHomes());
  try {
    writeFileAtomic(file, `${JSON.stringify(Object.fromEntries(record), null, 2)}\n`);
  } catch (err) {
    log.warn(
      `could not save the record of installed hooks in ${file}: ${errorMessage(err)}`,
      errorFields(err),
    );
  }
}

/** Drops the record of the hooks installed in `target`'s settings file, so the next install adds
 * back every hook the file lacks. */
export function forgetInstalledHooks(target: Exclude<JsonHookTarget, 'copilot'>): void {
  const { settings } = resolveJsonHookPaths(target);
  const record = readInstalledHooks();
  if (record.delete(settings)) saveInstalledHooks(record);
}

/** A time no earlier than the install of the hooks in `settingsPath`; null when there is no such
 * file. Both times bound it from above, and another agent's install moves the record's. */
export function hooksSince(settingsPath: string): number | null {
  const settings = fs.statSync(settingsPath, { throwIfNoEntry: false });
  if (settings === undefined) return null;
  if (!readInstalledHooks().has(settingsPath)) return settings.mtimeMs;
  const record = fs.statSync(installedHooksPathOn(processHomes()), { throwIfNoEntry: false });
  return Math.min(settings.mtimeMs, record?.mtimeMs ?? settings.mtimeMs);
}

/** Adds hippo's hooks to `target`'s settings file and migrates older hippo entries; a file that
 * is not JSON stays untouched. A hook the user removed after an earlier install is not added back
 * until `forgetInstalledHooks`. */
export function installJsonHooks(target: JsonHookTarget): InstallResult {
  const paths = resolveJsonHookPaths(target);
  const dir = path.dirname(paths.settings);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (target === 'copilot') {
    const current = fs.existsSync(paths.settings) ? fs.readFileSync(paths.settings, 'utf8') : null;
    const plan = planCopilotHooks(paths.settings, current);
    if (plan.write !== null) writeSettingsFile(paths.settings, plan.write);
    return plan.result;
  }
  const record = readInstalledHooks();
  // A deleted settings file took every hook with it, which is a fresh start rather than removals.
  const recorded = new Set(fs.existsSync(paths.settings) ? record.get(paths.settings) : []);
  const logs = {
    ...paths,
    compactLog: defaultPreCompactLogPath(processHomes()),
    noteLog: defaultNoteWrittenLogPath(processHomes()),
  };
  const plan = planJsonHooks(target, logs, readSettings(paths.settings), recorded);
  if (plan.write !== null) writeSettingsFile(paths.settings, plan.write);
  const installed = new Set([...recorded, ...plan.present]);
  if (installed.size > recorded.size) {
    record.set(paths.settings, [...installed]);
    saveInstalledHooks(record);
  }
  return plan.result;
}

/** Never rewrites a settings file that does not parse; a read failure (a permission, a folder)
 * throws to the caller. */
function readForRemoval(settingsPath: string): JsonValue | undefined {
  try {
    return readJsonFile(settingsPath);
  } catch (err) {
    if (!(err instanceof SyntaxError)) {
      throw new Error(`could not read ${settingsPath}: ${errorMessage(err)}`, { cause: err });
    }
    log.warn(
      `${settingsPath} is not valid JSON, so no hippo hooks were removed from it: ${err.message}`,
      errorFields(err),
    );
    return undefined;
  }
}

/** Removes hippo's own hook handlers from `target`'s settings file and keeps every other
 * handler; true when the file changed. */
export function uninstallJsonHooks(target: JsonHookTarget): boolean {
  const { settings: settingsPath } = resolveJsonHookPaths(target);
  // After uninstall the next install starts fresh, so it must not leave out a hook the user once
  // removed.
  if (target !== 'copilot') forgetInstalledHooks(target);
  if (!fs.existsSync(settingsPath)) return false;
  if (target === 'copilot') {
    // Copilot reads every file in its hooks folder, so hippo's own file goes whole and the user's
    // files stay.
    removeFile(settingsPath);
    return true;
  }
  const settings = readForRemoval(settingsPath);
  if (settings === undefined) return false;
  const plan = planHookRemoval(target, settings);
  if (plan.kept.length > 0) {
    process.stderr.write(
      `hippo kept these hook handlers in ${settingsPath} because they do not start with a hippo command; ` +
        `remove any that are hippo's by hand: ${plan.kept.map((c) => JSON.stringify(c)).join(', ')}\n`,
    );
  }
  if (plan.write === null) return false;
  writeSettingsFile(settingsPath, plan.write);
  return true;
}

/** Whether uninstall can edit settings.json; `invalidJson` marks a file that exists but is not
 * JSON hippo can edit, which `uninstallJsonHooks` reports only as false. */
export function checkUninstallable(
  target: JsonHookTarget,
): Pick<InstallResult, 'settingsPath' | 'invalidJson'> {
  const { settings: settingsPath } = resolveJsonHookPaths(target);
  if (!fs.existsSync(settingsPath)) return { settingsPath, invalidJson: false };
  return { settingsPath, invalidJson: !canEditHooks(tryReadJsonFile(settingsPath)) };
}
