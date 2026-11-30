import * as fs from 'node:fs';
import * as path from 'node:path';
import { errorMessage, log, errorFields } from '../../base/util/log.js';
import { writeFileAtomic } from '../../host/atomic-write.js';
import { isJsonObject, isJsonString, parseJson } from '../../base/util/json.js';
import { HIPPO_DIR } from '../../base/util/agent-homes.js';
import { PRIVATE_DIR } from '../../host/private-dir.js';
import { realpathOrResolve } from '../../host/real-path.js';

export const DAILY_TASK_NAME = 'hippo-daily-runner';

interface WorkspaceRegistry {
  version: 1;
  workspaces: string[];
}

function defaultRegistry(): WorkspaceRegistry {
  return {
    version: 1,
    workspaces: [],
  };
}

export function workspaceRegistryPath(globalRoot: string): string {
  return path.join(globalRoot, 'workspaces.json');
}

export function normalizeWorkspace(projectDir: string): string {
  return realpathOrResolve(projectDir).replace(/\\/g, '/');
}

function loadWorkspaceRegistry(globalRoot: string): WorkspaceRegistry {
  const registryPath = workspaceRegistryPath(globalRoot);
  if (!fs.existsSync(registryPath)) return defaultRegistry();

  let text: string;
  try {
    text = fs.readFileSync(registryPath, 'utf8');
  } catch (err) {
    log.warn(
      `workspace registry ${registryPath} could not be read (${errorMessage(err)}); starting with no workspaces`,
      errorFields(err),
    );
    return defaultRegistry();
  }
  try {
    const parsed = parseJson(text);
    const listed = isJsonObject(parsed) ? parsed['workspaces'] : undefined;
    const entries = Array.isArray(listed) ? listed : [];
    const strings = entries.filter(isJsonString);
    if (strings.length < entries.length) {
      log.warn(
        `workspace registry ${registryPath} has ${entries.length - strings.length} entries that are not paths; skipped`,
      );
    }
    return {
      version: 1,
      workspaces: [...new Set(strings.map(normalizeWorkspace).filter(Boolean))].sort(),
    };
  } catch (err) {
    // The next registration rewrites the file, so keep the bad copy for the user to recover entries
    // from.
    setAsideCorruptRegistry(registryPath, err);
    return defaultRegistry();
  }
}

function setAsideCorruptRegistry<E>(registryPath: string, err: E): void {
  const reason = errorMessage(err);
  const aside = `${registryPath}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  try {
    fs.renameSync(registryPath, aside);
    log.warn(
      `workspace registry ${registryPath} is corrupt (${reason}); moved it to ${aside} and starting with no workspaces`,
      errorFields(err),
    );
  } catch (renameErr) {
    log.warn(
      `workspace registry ${registryPath} is corrupt (${reason}) and could not be moved aside ` +
        `(${errorMessage(renameErr)}); ` +
        `starting with no workspaces`,
      errorFields(renameErr),
    );
  }
}

export function saveWorkspaceRegistry(globalRoot: string, registry: WorkspaceRegistry): void {
  fs.mkdirSync(globalRoot, PRIVATE_DIR);
  writeFileAtomic(
    workspaceRegistryPath(globalRoot),
    JSON.stringify(
      {
        version: 1,
        workspaces: [...new Set(registry.workspaces.map(normalizeWorkspace))].sort(),
      },
      null,
      2,
    ) + '\n',
  );
}

export function registerWorkspace(globalRoot: string, projectDir: string): WorkspaceRegistry {
  const registry = loadWorkspaceRegistry(globalRoot);
  registry.workspaces = [
    ...new Set([...registry.workspaces, normalizeWorkspace(projectDir)]),
  ].sort();
  saveWorkspaceRegistry(globalRoot, registry);
  return registry;
}

export function listRegisteredWorkspaces(globalRoot: string): string[] {
  return loadWorkspaceRegistry(globalRoot).workspaces;
}

// Crontab reads % as a newline and both shells expand $ and backtick; a backslash is a path
// separator on Windows only.
const UNSAFE_RUNNER_PATH_CHARS = /["`$%\n\r]/;

/** True when a runner path holds a character that would break the quoted command or split the
 * crontab line. */
export function hasUnsafeRunnerPathChars(runnerDir: string, platform: NodeJS.Platform): boolean {
  return (
    UNSAFE_RUNNER_PATH_CHARS.test(runnerDir) || (platform !== 'win32' && runnerDir.includes('\\'))
  );
}

export function buildDailyRunnerCommand(
  projectDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    const resolved = path.win32.resolve(projectDir).replace(/\\/g, '/');
    return `cd /d "${resolved}" && hippo daily-runner`;
  }
  const resolved = path.posix.resolve(projectDir.replace(/\\/g, '/'));
  return `cd "${resolved}" && hippo daily-runner`;
}

/** What the Windows task runs. A plain `cmd /c` task opens a visible console every morning. */
export function buildWindowsTaskRun(cmd: string): string {
  return `conhost.exe --headless cmd /c ${cmd}`;
}

/**
 * `text` for the inside of one double-quoted Windows argument: a backslash run before a quote or
 * the end doubles, so no quote ends the argument early.
 */
export function quoteInsideWindowsArg(text: string): string {
  return text.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&');
}

/** Argv for `schtasks`, passed without a shell: through cmd.exe the `&&` in /tr split the
 * command. */
export function buildSchtasksCreateArgs(taskName: string, cmd: string): string[] {
  return [
    '/create',
    '/tn',
    taskName,
    '/tr',
    buildWindowsTaskRun(cmd),
    '/sc',
    'daily',
    '/st',
    '06:15',
    '/f',
  ];
}

function realpathOrSelf(p: string): string {
  return fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p);
}

export function runDailyMaintenance(
  workspaces: readonly string[],
  runCommand: (cwd: string, args: string[]) => void,
  globalRoot?: string,
): void {
  const globalReal = globalRoot === undefined ? undefined : realpathOrSelf(globalRoot);
  for (const workspace of workspaces) {
    const resolved = normalizeWorkspace(workspace);
    const store = path.join(resolved, HIPPO_DIR);
    if (!fs.existsSync(store)) continue;
    runCommand(resolved, ['learn', '--git', '--days', '1']);
    // The home folder is registered and its .hippo is the global store, which the runner already
    // sleeps.
    if (globalReal !== undefined && realpathOrSelf(store) === globalReal) continue;
    runCommand(resolved, ['sleep']);
  }
}
