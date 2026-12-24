import * as fs from 'node:fs';
import * as path from 'node:path';
import { HIPPO_DIR } from '../../base/util/agent-homes.js';
import { normalizeWorkspace } from '../../host/workspace-registry.js';
import { isSharedStore } from '../../host/config-file.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';

export const DAILY_TASK_NAME = 'hippo-daily-runner';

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

/** A config that cannot be read counts as shared, so no commits are learned; that project's sleep
 * then fails and is counted, and the later projects still run. */
function sharedOrUnreadable(store: string): boolean {
  try {
    return isSharedStore(store);
  } catch (err) {
    log.warn(
      `daily job: cannot read the config of ${store}: ${errorMessage(err)}`,
      errorFields(err),
    );
    return true;
  }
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
    // Its sleep says why; a typed `learn --git` still runs there.
    if (!sharedOrUnreadable(store)) runCommand(resolved, ['learn', '--git', '--days', '1']);
    // The home folder is registered and its .hippo is the global store, which the runner already
    // sleeps.
    if (globalReal !== undefined && realpathOrSelf(store) === globalReal) continue;
    runCommand(resolved, ['sleep']);
  }
}
