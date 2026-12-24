// The Codex launcher wrapper: where its files go, which paths an install may touch, and the script text it writes;
// surface/hooks-install/codex-wrapper.ts moves and writes the files.
import * as path from 'node:path';
import { packageRoot } from '../../../host/package-root.js';
import { HIPPO_CODEX_WRAPPER_MARKER } from './shared.js';
import { HIPPO_DIR, codexHomeDir, userHome, type Homes } from '../../../base/util/agent-homes.js';
import { isJsonString } from '../../../base/util/json.js';

export interface CodexWrapperPaths {
  wrapperDir: string;
  metadataPath: string;
  wrapperCmdPath: string;
  wrapperPs1Path: string;
  wrapperShPath: string;
  logFile: string;
  runsDir: string;
  codexHome: string;
  historyPath: string;
}

export interface CodexWrapperInstallResult {
  installed: boolean;
  metadataPath: string;
  realCodexPath: string;
  commandPath: string;
  backupPath: string;
  installMode: 'same-path' | 'cmd-shim';
}

export interface CodexWrapperMetadata {
  originalCodexPath: string;
  realCodexPath: string;
  commandPath: string;
  backupPath: string;
  installMode: 'same-path' | 'cmd-shim';
  logFile: string;
  installedAt: string;
  /** The hippo CLI the user opted in; absent in metadata written before this field. */
  hippoCliPath?: string;
}

export interface EnsureCodexWrapperResult {
  status:
    | 'installed'
    | 'already-installed'
    | 'not-found'
    | 'source-checkout'
    | 'other-install'
    | 'foreign-metadata';
  metadataPath?: string;
  realCodexPath?: string;
  commandPath?: string;
  backupPath?: string;
}

/** Where the wrapper, its metadata and its logs live under the machine's home folder. */
export function codexWrapperPathsOn(homes: Homes): CodexWrapperPaths {
  const home = userHome(homes);
  const codexHome = codexHomeDir(home, homes.env);
  const wrapperDir = path.join(home, HIPPO_DIR, 'bin');
  return {
    wrapperDir,
    metadataPath: path.join(home, HIPPO_DIR, 'integrations', 'codex.json'),
    wrapperCmdPath: path.join(wrapperDir, 'codex.cmd'),
    wrapperPs1Path: path.join(wrapperDir, 'codex.ps1'),
    wrapperShPath: path.join(wrapperDir, 'codex'),
    logFile: path.join(home, HIPPO_DIR, 'logs', 'codex-sleep.log'),
    runsDir: path.join(home, HIPPO_DIR, 'runs', 'codex'),
    codexHome,
    historyPath: path.join(codexHome, 'history.jsonl'),
  };
}

export function pathEquals(a: string, b: string): boolean {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

// The launchers detectRealCodexPath looks for, so the only originals the installer can have
// recorded.
export const CODEX_LAUNCHER_NAMES: readonly string[] =
  process.platform === 'win32' ? ['codex.cmd', 'codex.ps1', 'codex.exe', 'codex'] : ['codex'];

/** Metadata the installer could have written: each path is the install plan of one codex
 * launcher, so the one rename it can drive is `codex.hippo-real<ext>` back onto that launcher. */
export function namesInstallerPaths(metadata: CodexWrapperMetadata): boolean {
  const { originalCodexPath, realCodexPath, commandPath, backupPath } = metadata;
  if (![originalCodexPath, realCodexPath, commandPath, backupPath].every(isJsonString)) {
    return false;
  }
  if (!path.isAbsolute(originalCodexPath)) return false;
  const name = path.basename(originalCodexPath);
  if (!CODEX_LAUNCHER_NAMES.includes(process.platform === 'win32' ? name.toLowerCase() : name)) {
    return false;
  }
  const plan = resolveCodexInstallPlan(originalCodexPath);
  return (
    pathEquals(backupPath, plan.backupPath) &&
    pathEquals(realCodexPath, plan.backupPath) &&
    pathEquals(commandPath, plan.commandPath)
  );
}

export function resolveHippoCliPath(): string {
  return path.join(packageRoot(), 'bin', 'hippo.js');
}

function quoteForShell(value: string): string {
  return `"${value.replace(/(["\\$`])/g, '\\$1')}"`;
}

function quoteForPowerShell(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function quoteForCmd(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

export function resolveCodexInstallPlan(originalCodexPath: string) {
  const dir = path.dirname(originalCodexPath);
  const ext = path.extname(originalCodexPath).toLowerCase();
  const name = path.basename(originalCodexPath, ext);
  const backupPath = path.join(dir, `${name}.hippo-real${ext}`);

  if (process.platform === 'win32' && ext === '.exe') {
    return {
      commandPath: path.join(dir, `${name}.cmd`),
      backupPath,
      installMode: 'cmd-shim' as const,
    };
  }

  return {
    commandPath: originalCodexPath,
    backupPath,
    installMode: 'same-path' as const,
  };
}

const REPAIR_NOTICE =
  'hippo: the hippo install behind this wrapper is gone, so Codex started without it. ' +
  'Repair: hippo hook install codex';

interface WrapperTargets {
  nodePath: string;
  hippoCliPath: string;
  backupPath: string;
}

// Each script falls back to the real launcher, so removing this hippo never breaks `codex`.
function powerShellWrapper({ nodePath, hippoCliPath, backupPath }: WrapperTargets): string {
  const [node, cli] = [quoteForPowerShell(nodePath), quoteForPowerShell(hippoCliPath)];
  return [
    `# ${HIPPO_CODEX_WRAPPER_MARKER}`,
    `if ((Test-Path -LiteralPath ${node}) -and (Test-Path -LiteralPath ${cli})) {`,
    `  & ${node} ${cli} codex-run -- @args`,
    '  exit $LASTEXITCODE',
    '}',
    `[Console]::Error.WriteLine(${quoteForPowerShell(REPAIR_NOTICE)})`,
    `& ${quoteForPowerShell(backupPath)} @args`,
    'exit $LASTEXITCODE',
    '',
  ].join('\n');
}

// cmd.exe reads on at its old byte offset after each command, so a rewrite under a running Codex lands anywhere:
// each command leaves on its own line, and a released wrapper (under 2000 bytes) resumes in blank lines.
const CMD_LEAVE = '& call exit /b %%errorlevel%%';
const CMD_RESUME_PAD: readonly string[] = Array.from({ length: 1000 }, () => '');

function cmdWrapper({ nodePath, hippoCliPath, backupPath }: WrapperTargets): string {
  const [node, cli] = [quoteForCmd(nodePath), quoteForCmd(hippoCliPath)];
  return [
    '@echo off',
    `REM ${HIPPO_CODEX_WRAPPER_MARKER}`,
    'goto run',
    ...CMD_RESUME_PAD,
    'exit /b %errorlevel%',
    ':run',
    `if not exist ${node} goto direct`,
    `if not exist ${cli} goto direct`,
    `${node} ${cli} codex-run -- %* ${CMD_LEAVE}`,
    // Reached only if an unclosed quote in an argument swallowed the exit above.
    'exit /b %errorlevel%',
    ':direct',
    `echo ${REPAIR_NOTICE} 1>&2`,
    // No `call`: it would expand the user's % signs a second time.
    `${quoteForCmd(backupPath)} %* ${CMD_LEAVE}`,
    '',
  ].join('\r\n');
}

function shWrapper({ nodePath, hippoCliPath, backupPath }: WrapperTargets): string {
  const [node, cli] = [quoteForShell(nodePath), quoteForShell(hippoCliPath)];
  return [
    '#!/usr/bin/env sh',
    `# ${HIPPO_CODEX_WRAPPER_MARKER}`,
    `if [ -x ${node} ] && [ -f ${cli} ]; then`,
    `  exec ${node} ${cli} codex-run -- "$@"`,
    'fi',
    `echo ${quoteForShell(REPAIR_NOTICE)} >&2`,
    `exec ${quoteForShell(backupPath)} "$@"`,
    '',
  ].join('\n');
}

/** The wrapper script for a launcher at `commandPath`: PowerShell for .ps1, cmd for .cmd or .bat
 * on Windows, else sh; each runs `hippo codex-run`, or the backed-up launcher if hippo is gone. */
export function codexLauncherWrapperText({
  commandPath,
  ...targets
}: WrapperTargets & { commandPath: string }): string {
  const ext = path.extname(commandPath).toLowerCase();
  if (process.platform === 'win32' && ext === '.ps1') return powerShellWrapper(targets);
  if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    return cmdWrapper(targets);
  }
  return shWrapper(targets);
}

export function installResult(
  metadataPath: string,
  metadata: CodexWrapperMetadata,
): CodexWrapperInstallResult {
  return {
    installed: true,
    metadataPath,
    realCodexPath: metadata.realCodexPath,
    commandPath: metadata.commandPath,
    backupPath: metadata.backupPath,
    installMode: metadata.installMode,
  };
}

/** Why a repair must not re-point the user's launcher, or null when it may: the CLI the user opted
 * in, or any once that one is stale, and never a checkout, whose folder may be deleted. */
export function repairRefusal(
  metadata: CodexWrapperMetadata,
  hippoCliPath: string,
  optedInIsStale: boolean,
): 'other-install' | 'source-checkout' | null {
  const recorded = metadata.hippoCliPath;
  if (isJsonString(recorded) && !pathEquals(recorded, hippoCliPath) && !optedInIsStale) {
    return 'other-install';
  }
  const packageDir = path.dirname(path.dirname(hippoCliPath));
  if (path.basename(path.dirname(packageDir)).toLowerCase() !== 'node_modules') {
    return 'source-checkout';
  }
  return null;
}
