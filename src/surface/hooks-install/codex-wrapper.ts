// Installs and removes the Codex launcher wrapper on disk: reads its metadata, moves the launcher
// aside and writes the wrapper. The paths and script text are rules/codex-wrapper.ts.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { removeFile, writeFileAtomic } from '../../host/atomic-write.js';
import { envPathDirs } from '../../base/util/env.js';
import { isJsonObject, isJsonString, type JsonValue } from '../../base/util/json.js';
import { errorCode, errorFields, errorMessage, log } from '../../base/util/log.js';
import {
  CODEX_LAUNCHER_NAMES,
  codexLauncherWrapperText,
  installResult,
  namesInstallerPaths,
  pathEquals,
  repairRefusal,
  resolveCodexInstallPlan,
  codexWrapperPathsOn,
  resolveHippoCliPath,
  wrapperHippoCliPath,
  type CodexWrapperInstallResult,
  type CodexWrapperMetadata,
  type CodexWrapperPaths,
  type EnsureCodexWrapperResult,
} from './rules/codex-wrapper.js';
import { HIPPO_CODEX_WRAPPER_MARKER } from './rules/shared.js';
import { processHomes } from '../../host/agent-homes.js';
import { PRIVATE_DIR } from '../../host/private-dir.js';

// The installer module exposes the paths it installs to.
/** Where the wrapper, its metadata and its logs live under this process's home folder. */
export function resolveCodexWrapperPaths(): CodexWrapperPaths {
  return codexWrapperPathsOn(processHomes());
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

const METADATA_TEXT_FIELDS = [
  'originalCodexPath',
  'realCodexPath',
  'commandPath',
  'backupPath',
  'logFile',
  'installedAt',
] as const;

/** The check at the parse site; whether the paths are the installer's own is
 * isCodexWrapperMetadataValid's. */
function isCodexWrapperMetadataRecord(value: JsonValue): value is JsonValue & CodexWrapperMetadata {
  if (!isJsonObject(value)) return false;
  if (!METADATA_TEXT_FIELDS.every((field) => isJsonString(value[field]))) return false;
  if (value['installMode'] !== 'same-path' && value['installMode'] !== 'cmd-shim') return false;
  if (value['sharedLauncher'] !== undefined && value['sharedLauncher'] !== true) return false;
  return value['hippoCliPath'] === undefined || isJsonString(value['hippoCliPath']);
}

function readCodexWrapperMetadata(): CodexWrapperMetadata | null {
  const { metadataPath } = resolveCodexWrapperPaths();
  if (!fs.existsSync(metadataPath)) return null;
  try {
    const parsed: JsonValue = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
    if (isCodexWrapperMetadataRecord(parsed)) return parsed;
    log.warn(`codex wrapper metadata ${metadataPath} has the wrong shape; it is ignored`);
    return null;
  } catch (err) {
    // Unreadable metadata is treated like the missing-file case above, after the cause is logged.
    if (errorCode(err) !== 'ENOENT') {
      log.warn(
        `codex wrapper metadata ${metadataPath} unreadable: ${errorMessage(err)}`,
        errorFields(err),
      );
    }
    return null;
  }
}

function readTextFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    // Callers treat an unreadable file as absent; only a missing one is silent.
    if (errorCode(err) !== 'ENOENT') {
      log.warn(`cannot read ${filePath}: ${errorMessage(err)}`, errorFields(err));
    }
    return null;
  }
}

function isHippoCodexWrapperFile(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  const text = readTextFile(filePath);
  return text !== null && text.includes(HIPPO_CODEX_WRAPPER_MARKER);
}

function isCodexWrapperMetadataValid(
  metadata: CodexWrapperMetadata | null,
): metadata is CodexWrapperMetadata {
  if (!metadata) return false;
  return (
    namesInstallerPaths(metadata) &&
    fs.existsSync(metadata.realCodexPath) &&
    fs.existsSync(metadata.backupPath) &&
    isHippoCodexWrapperFile(metadata.commandPath)
  );
}

function wrapperTextFor(commandPath: string, backupPath: string): string {
  return codexLauncherWrapperText({
    commandPath,
    backupPath,
    nodePath: process.execPath,
    hippoCliPath: resolveHippoCliPath(),
  });
}

function launcherSlot(original: string): LauncherSlot {
  return { original, plan: resolveCodexInstallPlan(original) };
}

const isExe = (launcher: string): boolean => path.extname(launcher).toLowerCase() === '.exe';

/** The launchers npm puts beside the recorded one on Windows, one for each shell: PowerShell starts
 * codex.ps1 and Git Bash the file without an extension. The record names only the first. */
function siblingSlots(recorded: string): LauncherSlot[] {
  if (isExe(recorded)) return [];
  return CODEX_LAUNCHER_NAMES.filter((name) => !isExe(name))
    .map((name) => path.join(path.dirname(recorded), name))
    .filter((original) => !pathEquals(original, recorded))
    .map(launcherSlot);
}

/** The sh launcher beside a wrapped codex.exe: Git Bash never starts a .cmd by its bare name. */
const exeShellLauncher = (recorded: string): string => path.join(path.dirname(recorded), 'codex');

function wrapSiblingLaunchers(recorded: string): void {
  const shell = exeShellLauncher(recorded);
  if (isExe(recorded) && (!fs.existsSync(shell) || isHippoCodexWrapperFile(shell))) {
    writeExecutableFile(shell, wrapperTextFor(shell, resolveCodexInstallPlan(recorded).backupPath));
  }
  for (const { original, plan } of siblingSlots(recorded)) {
    if (!fs.existsSync(original) && !fs.existsSync(plan.backupPath)) continue;
    backUpRealLauncher(original, plan.backupPath);
    const text = wrapperTextFor(original, plan.backupPath);
    if (readTextFile(original) !== text) writeExecutableFile(original, text);
  }
}

function writeRecord(record: CodexWrapperMetadata): void {
  writeFileAtomic(resolveCodexWrapperPaths().metadataPath, JSON.stringify(record, null, 2) + '\n');
}

/** The hippo that the wrapper at `commandPath` starts, or null when no hippo wrapper there names one. */
function wrappedHippo(commandPath: string): string | null {
  const text = readTextFile(commandPath);
  if (!text?.includes(HIPPO_CODEX_WRAPPER_MARKER)) return null;
  return wrapperHippoCliPath(text, path.dirname(commandPath));
}

/** `record`, saved for this home so that `codex-run` starts here, when the launcher stays as it is: a
 * present hippo wrapped it, another one or any once the record says so. Null when this install writes it. */
function keptForOtherHippo(record: CodexWrapperMetadata): CodexWrapperMetadata | null {
  const cli = wrappedHippo(record.commandPath);
  if (cli === null || !fs.existsSync(cli) || !fs.existsSync(record.backupPath)) return null;
  if (!record.sharedLauncher && pathEquals(cli, resolveHippoCliPath())) return null;
  if (record.sharedLauncher && record.hippoCliPath === cli) return record;
  const kept: CodexWrapperMetadata = { ...record, hippoCliPath: cli, sharedLauncher: true };
  writeRecord(kept);
  return kept;
}

/** Re-writes hippo's own wrapper when this install would write a different one, and records it. */
function refreshCodexWrapper(metadata: CodexWrapperMetadata): CodexWrapperMetadata {
  const kept = metadata.sharedLauncher ? keptForOtherHippo(metadata) : null;
  if (kept) return kept;
  wrapSiblingLaunchers(metadata.originalCodexPath);
  const text = wrapperTextFor(metadata.commandPath, metadata.backupPath);
  // The record is compared too, so one that failed to write is retried.
  const recorded = metadata.hippoCliPath === resolveHippoCliPath();
  if (recorded && readTextFile(metadata.commandPath) === text) return metadata;
  writeExecutableFile(metadata.commandPath, text);
  const next: CodexWrapperMetadata = {
    ...metadata,
    hippoCliPath: resolveHippoCliPath(),
    installedAt: new Date().toISOString(),
    sharedLauncher: undefined,
  };
  writeRecord(next);
  return next;
}

function cleanupLegacyCodexPathWrappers(paths: CodexWrapperPaths): void {
  for (const filePath of [paths.wrapperCmdPath, paths.wrapperPs1Path, paths.wrapperShPath]) {
    if (fs.existsSync(filePath)) removeFile(filePath);
  }
}

/** The Codex launcher `hippo codex-run` may start: only the backup the installer made, never a
 * path the metadata names on its own say. */
export function installedRealCodexPath(): string {
  const { metadataPath } = resolveCodexWrapperPaths();
  if (!fs.existsSync(metadataPath)) {
    throw new Error('Codex wrapper is not installed. Run `hippo hook install codex` first.');
  }
  const metadata = readCodexWrapperMetadata();
  if (!isCodexWrapperMetadataValid(metadata)) {
    throw new Error(
      `${metadataPath} does not describe a Codex wrapper hippo installed, so Codex was not started. ` +
        'Run `hippo hook install codex` again.',
    );
  }
  return metadata.realCodexPath;
}

interface LauncherSlot {
  original: string;
  plan: ReturnType<typeof resolveCodexInstallPlan>;
}

/** The launcher paths of each PATH folder, in PATH order, wrapper folder excluded, with their
 * install plans. */
function pathLauncherFolders(): LauncherSlot[][] {
  const { wrapperDir } = resolveCodexWrapperPaths();
  const folders = envPathDirs()
    .map((entry) => entry.trim())
    .filter(Boolean)
    .filter((entry) => !pathEquals(entry, wrapperDir));
  return folders.map((folder) =>
    CODEX_LAUNCHER_NAMES.map((name) => launcherSlot(path.join(folder, name))),
  );
}

/** Whether the plan's command path is empty or hippo's wrapper, so writing a wrapper there loses no
 * launcher; a cmd shim for a vacated exe slot would otherwise overwrite a live codex.cmd. */
function commandPathIsFree(plan: LauncherSlot['plan']): boolean {
  return !fs.existsSync(plan.commandPath) || isHippoCodexWrapperFile(plan.commandPath);
}

export function detectRealCodexPath(): string | null {
  const metadata = readCodexWrapperMetadata();
  if (isCodexWrapperMetadataValid(metadata)) return metadata.realCodexPath;

  // The first folder with a launcher wins, as the shell would resolve `codex`; within a folder a
  // backup beside an empty slot means an install stopped after its rename, so the slot is the launcher.
  for (const slots of pathLauncherFolders()) {
    const vacated = slots.find(
      ({ original, plan }) =>
        fs.existsSync(plan.backupPath) && !fs.existsSync(original) && commandPathIsFree(plan),
    );
    if (vacated) {
      log.info(
        `recovered an interrupted codex wrapper install from the backup ${vacated.plan.backupPath}`,
      );
      return vacated.original;
    }
    const present = slots.find(({ original }) => fs.existsSync(original));
    if (present) return present.original;
  }

  return null;
}

function writeExecutableFile(filePath: string, content: string): void {
  writeFileAtomic(filePath, content);
  try {
    fs.chmodSync(filePath, 0o755);
  } catch (err) {
    // The mode bit means nothing on Windows; elsewhere a wrapper that is not executable breaks
    // `codex`, so say so.
    log.warn(`could not mark ${filePath} executable: ${errorMessage(err)}`, errorFields(err));
  }
}

export function installCodexWrapper(realCodexPath?: string): CodexWrapperInstallResult {
  const existingMetadata = readCodexWrapperMetadata();
  if (isCodexWrapperMetadataValid(existingMetadata) && !realCodexPath) {
    cleanupLegacyCodexPathWrappers(resolveCodexWrapperPaths());
    const current = refreshCodexWrapper(existingMetadata);
    return installResult(resolveCodexWrapperPaths().metadataPath, current);
  }

  const resolvedRealCodexPath = realCodexPath ?? detectRealCodexPath();
  if (!resolvedRealCodexPath) {
    throw new Error('Could not locate the real Codex executable on PATH.');
  }

  const paths = resolveCodexWrapperPaths();
  makeWrapperDirs(paths);
  cleanupLegacyCodexPathWrappers(paths);

  const plan = resolveCodexInstallPlan(resolvedRealCodexPath);
  ensureDir(path.dirname(plan.commandPath));

  if (isCodexWrapperMetadataValid(existingMetadata)) {
    uninstallCodexWrapper();
  }

  const metadata: CodexWrapperMetadata = {
    originalCodexPath: resolvedRealCodexPath,
    realCodexPath: plan.backupPath,
    commandPath: plan.commandPath,
    backupPath: plan.backupPath,
    installMode: plan.installMode,
    logFile: paths.logFile,
    installedAt: new Date().toISOString(),
    hippoCliPath: resolveHippoCliPath(),
  };
  const kept = keptForOtherHippo(metadata);
  if (kept) return installResult(paths.metadataPath, kept);

  backUpRealLauncher(resolvedRealCodexPath, plan.backupPath);
  writeExecutableFile(plan.commandPath, wrapperTextFor(plan.commandPath, plan.backupPath));
  wrapSiblingLaunchers(resolvedRealCodexPath);
  writeRecord(metadata);

  return installResult(paths.metadataPath, metadata);
}

function makeWrapperDirs(paths: CodexWrapperPaths): void {
  // These live under ~/.hippo, which this may be the first write to make.
  for (const dir of [
    path.dirname(paths.metadataPath),
    path.dirname(paths.logFile),
    paths.runsDir,
  ]) {
    fs.mkdirSync(dir, PRIVATE_DIR);
  }
}

/** Our wrapper stands where Codex was, and the Codex it moved aside is no longer there. */
export class CodexGoneError extends Error {}

function backUpRealLauncher(realCodexPath: string, backupPath: string): void {
  // The launcher is gone and its backup is not: an earlier install already made this rename.
  if (!fs.existsSync(realCodexPath) && fs.existsSync(backupPath)) return;
  // A launcher that is not our wrapper is the current codex, so it replaces any older backup a
  // Codex update left.
  if (!isHippoCodexWrapperFile(realCodexPath)) {
    fs.renameSync(realCodexPath, backupPath);
  } else if (!fs.existsSync(backupPath)) {
    throw new CodexGoneError(
      `${realCodexPath} is hippo's wrapper and the Codex it wrapped is gone; reinstall Codex`,
    );
  }
}

/** Whether a shared record's launcher still runs the hippo of the home that wrapped it. */
function isStillTheOtherWrapper(record: CodexWrapperMetadata): boolean {
  if (!record.sharedLauncher) return false;
  const cli = wrappedHippo(record.commandPath);
  return cli !== null && (cli === record.hippoCliPath || !pathEquals(cli, resolveHippoCliPath()));
}

/** Moves files only along the install plan of the recorded launcher, and never puts the backup
 * over a launcher that is not our wrapper. */
function restoreCodexLauncher(metadata: CodexWrapperMetadata, metadataPath: string): boolean {
  if (!namesInstallerPaths(metadata)) {
    log.warn(
      `codex wrapper metadata ${metadataPath} names paths hippo never wrote; no launcher file was moved`,
    );
    return false;
  }
  if (isStillTheOtherWrapper(metadata)) return false;
  const shell = exeShellLauncher(metadata.originalCodexPath);
  if (isExe(metadata.originalCodexPath) && isHippoCodexWrapperFile(shell)) fs.unlinkSync(shell);
  const slots = [
    launcherSlot(metadata.originalCodexPath),
    ...siblingSlots(metadata.originalCodexPath),
  ];
  return slots.map(restoreSlot).some(Boolean);
}

function restoreSlot({ original, plan }: LauncherSlot): boolean {
  let changed = false;
  if (isHippoCodexWrapperFile(plan.commandPath)) {
    removeFile(plan.commandPath);
    changed = true;
  }
  if (!fs.existsSync(plan.backupPath)) return changed;
  if (fs.existsSync(original)) {
    log.warn(`kept ${plan.backupPath}: a newer codex launcher already sits at ${original}`);
    return changed;
  }
  fs.renameSync(plan.backupPath, original);
  return true;
}

/** With no metadata, a backup beside an empty or hippo-wrapped slot is an install that stopped
 * part-way; a slot or command path holding a real launcher is never touched. */
function restoreLeftoverBackups(): boolean {
  let changed = false;
  for (const { original, plan } of pathLauncherFolders().flat()) {
    if (!fs.existsSync(plan.backupPath)) continue;
    if (fs.existsSync(original) && !isHippoCodexWrapperFile(original)) continue;
    if (!commandPathIsFree(plan)) continue;
    if (isHippoCodexWrapperFile(plan.commandPath)) removeFile(plan.commandPath);
    fs.renameSync(plan.backupPath, original);
    changed = true;
  }
  return changed;
}

export function uninstallCodexWrapper(): boolean {
  const paths = resolveCodexWrapperPaths();
  const metadata = readCodexWrapperMetadata();
  let changed =
    metadata === null
      ? restoreLeftoverBackups()
      : restoreCodexLauncher(metadata, paths.metadataPath);

  cleanupLegacyCodexPathWrappers(paths);

  if (fs.existsSync(paths.metadataPath)) {
    removeFile(paths.metadataPath);
    changed = true;
  }

  return changed;
}

export function ensureCodexWrapperInstalled(): EnsureCodexWrapperResult {
  const metadata = readCodexWrapperMetadata();
  if (isCodexWrapperMetadataValid(metadata)) {
    cleanupLegacyCodexPathWrappers(resolveCodexWrapperPaths());
    return {
      status: 'already-installed',
      metadataPath: resolveCodexWrapperPaths().metadataPath,
      realCodexPath: metadata.realCodexPath,
      commandPath: metadata.commandPath,
      backupPath: metadata.backupPath,
      sharedHippoCliPath: metadata.sharedLauncher ? metadata.hippoCliPath : undefined,
    };
  }

  if (metadata) {
    const { metadataPath } = resolveCodexWrapperPaths();
    // Metadata hippo never wrote could aim a repair at any file, so it changes nothing until the
    // user reinstalls.
    if (!namesInstallerPaths(metadata)) {
      log.warn(
        `codex wrapper metadata ${metadataPath} names paths hippo never wrote, so the wrapper was not ` +
          'repaired; run `hippo hook install codex` to replace it',
      );
      return { status: 'foreign-metadata', metadataPath };
    }
    uninstallCodexWrapper();
  }

  const detectedRealCodexPath = detectRealCodexPath();
  if (!detectedRealCodexPath) {
    return { status: 'not-found' };
  }

  const result = installCodexWrapper(detectedRealCodexPath);
  return {
    status: result.sharedHippoCliPath === undefined ? 'installed' : 'already-installed',
    metadataPath: result.metadataPath,
    realCodexPath: result.realCodexPath,
    commandPath: result.commandPath,
    backupPath: result.backupPath,
    sharedHippoCliPath: result.sharedHippoCliPath,
  };
}

/** Wrapper metadata on this machine means the user opted in once, via `hippo hook install
 * codex`. */
export function isCodexWrapperInstalled(): boolean {
  return readCodexWrapperMetadata() !== null;
}

/** Re-ensures the wrapper only where its metadata, the user's opt-in record, exists: replacing
 * another vendor's binary without `hippo hook install codex` breaks consent and reads as
 * hijacking to security scanners. */
export function repairCodexWrapperIfInstalled(
  hippoCliPath: string = resolveHippoCliPath(),
): EnsureCodexWrapperResult {
  const metadata = readCodexWrapperMetadata();
  if (metadata === null) {
    return { status: 'not-found' };
  }
  const optedIn = metadata.hippoCliPath;
  const gone = optedIn !== undefined && !fs.existsSync(optedIn);
  const refusal = repairRefusal(metadata, hippoCliPath, gone);
  if (refusal !== null) return { status: refusal };
  // Not in `ensureCodexWrapperInstalled`, which would skip the refusal above.
  if (isCodexWrapperMetadataValid(metadata)) refreshCodexWrapper(metadata);
  return ensureCodexWrapperInstalled();
}
