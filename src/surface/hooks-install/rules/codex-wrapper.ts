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
  /** The other hippo whose wrapper the install left as it is; absent when this one wrote it. */
  sharedHippoCliPath?: string;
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
  /** The launcher holds the wrapper of another home's hippo, which `hippoCliPath` then names. */
  sharedLauncher?: true;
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
  sharedHippoCliPath?: string;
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
  'hippo: the hippo install behind this wrapper is gone, so it is starting Codex without hippo. ' +
  'Repair: hippo hook install codex. If you removed hippo, delete this wrapper, then rename ' +
  'the codex.hippo-real file beside it to codex, with the same extension.';

interface WrapperTargets {
  nodePath: string;
  hippoCliPath: string;
  backupPath: string;
}

// Each script falls back to the real launcher, so removing this hippo never breaks `codex`.
function powerShellWrapper({ nodePath, hippoCliPath, backupPath }: WrapperTargets): string {
  const [node, cli] = [quoteForPowerShell(nodePath), quoteForPowerShell(hippoCliPath)];
  const text = [
    `# ${HIPPO_CODEX_WRAPPER_MARKER}`,
    `if ((Test-Path -LiteralPath ${node}) -and (Test-Path -LiteralPath ${cli})) {`,
    `  if ($MyInvocation.ExpectingInput) { $input | & ${node} ${cli} codex-run -- @args }`,
    `  else { & ${node} ${cli} codex-run -- @args }`,
    '  exit $LASTEXITCODE',
    '}',
    `[Console]::Error.WriteLine(${quoteForPowerShell(REPAIR_NOTICE)})`,
    `if ($MyInvocation.ExpectingInput) { $input | & ${quoteForPowerShell(backupPath)} @args }`,
    `else { & ${quoteForPowerShell(backupPath)} @args }`,
    'exit $LASTEXITCODE',
    '',
  ].join('\n');
  // Windows PowerShell 5.1 reads a script without a byte order mark in the ANSI code page.
  return Buffer.byteLength(text) === text.length ? text : `\uFEFF${text}`;
}

/** `head`, blank lines, then `tail`, so that `tail` ends at byte `end`. */
function endAt(head: string, tail: string, end: number): string {
  const gap = Math.max(0, end - Buffer.byteLength(head + tail));
  return head + '\r\n'.repeat(gap >> 1) + ' '.repeat(gap % 2) + tail;
}

// cmd.exe reads on at its old byte offset after Codex ends, even in a rewritten file: each Codex line ends at a fixed
// byte with no text after %*, and a released wrapper (under 2000 bytes) resumes in blank lines.
function cmdWrapper({ nodePath, hippoCliPath, backupPath }: WrapperTargets): string {
  // cmd reads this file in the console code page: %~dp0 only for a path it would misread, since that
  // fails for a quoted bare name. No `call`, which re-expands % signs.
  const here = path.dirname(backupPath);
  const reach = (file: string): string =>
    (/^[ -~]*$/.test(file) && !file.includes('%')) || !file.startsWith(here + path.sep)
      ? quoteForCmd(file)
      : `"%~dp0${path.relative(here, file)}"`;
  const [node, cli] = [reach(nodePath), reach(hippoCliPath)];
  const leave = 'exit /b %errorlevel%\r\n';
  const fallback = `${reach(backupPath)} %*`;
  const direct = endAt(
    `@echo off\r\nREM ${HIPPO_CODEX_WRAPPER_MARKER}\r\ngoto run\r\n`,
    `${leave}:direct\r\necho ${REPAIR_NOTICE} 1>&2\r\n${fallback}\r\n`,
    4096,
  );
  return endAt(
    direct + leave,
    `:run\r\nif not exist ${node} goto direct\r\nif not exist ${cli} goto direct\r\n${node} ${cli} codex-run -- %*\r\n`,
    6144,
  );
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

// The `codex-run` line of each form above; the capture is the quoted hippo path after the quoted node path.
const POWERSHELL_RUN = /'(?:[^'\n]|'')*' '((?:[^'\n]|'')*)' codex-run -- @args/;
const SH_RUN = /"(?:[^"\\\n]|\\.)*" "((?:[^"\\\n]|\\.)*)" codex-run -- "\$@"/;
const CMD_RUN = /"[^\n]*?" "([^\n]*)" codex-run -- %\*/;

/** The hippo CLI that the wrapper script `text` in `wrapperDir` starts, or null when none can be read. */
export function wrapperHippoCliPath(text: string, wrapperDir: string): string | null {
  const powerShell = POWERSHELL_RUN.exec(text)?.[1];
  if (powerShell !== undefined) return powerShell.replaceAll("''", "'");
  const sh = SH_RUN.exec(text)?.[1];
  if (sh !== undefined) return sh.replace(/\\(["\\$`])/g, '$1');
  const cmd = CMD_RUN.exec(text)?.[1];
  if (cmd === undefined) return null;
  const beside = '%~dp0';
  return cmd.startsWith(beside)
    ? path.join(wrapperDir, cmd.slice(beside.length))
    : cmd.replaceAll('""', '"');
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
    sharedHippoCliPath: metadata.sharedLauncher ? metadata.hippoCliPath : undefined,
  };
}

/** Why a repair must not re-point the user's launcher, or null when it may: the CLI the user opted
 * in, or any once that one is gone, and never a checkout, whose folder may be deleted. */
export function repairRefusal(
  metadata: CodexWrapperMetadata,
  hippoCliPath: string,
  optedInIsGone: boolean,
): 'other-install' | 'source-checkout' | null {
  const recorded = metadata.hippoCliPath;
  if (isJsonString(recorded) && !pathEquals(recorded, hippoCliPath) && !optedInIsGone) {
    return 'other-install';
  }
  const packageDir = path.dirname(path.dirname(hippoCliPath));
  if (path.basename(path.dirname(packageDir)).toLowerCase() !== 'node_modules') {
    return 'source-checkout';
  }
  return null;
}
