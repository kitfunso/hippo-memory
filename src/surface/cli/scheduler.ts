import * as fs from 'node:fs';
import * as path from 'node:path';
import { HIPPO_DIR } from '../../base/util/agent-homes.js';
import { normalizeWorkspace } from '../../host/workspace-registry.js';
import { processHomes } from '../../host/agent-homes.js';
import { envPathDirs } from '../../base/util/env.js';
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

/**
 * The folders of the `hippo` the user starts now and of its node. Cron's PATH is /usr/bin:/bin, so
 * the line names them; real paths, since fnm's folder is a link that goes with the shell.
 */
function runnerPathDirs(): string[] {
  // npx and npm scripts put a node_modules/.bin first for one run, so an installed hippo wins.
  const found = envPathDirs().filter((dir) => fs.existsSync(path.join(dir, 'hippo')));
  const onPath =
    found.find((dir) => path.basename(path.dirname(dir)) !== 'node_modules') ?? found[0];
  const dirs = [onPath ?? path.dirname(process.argv[1] ?? ''), path.dirname(process.execPath)];
  return [...new Set(dirs.map(realpathOrSelf))];
}

/** Outside the default ~/.hippo the command names its store: neither scheduler reads the shell
 * profile that sets HIPPO_HOME. */
export function buildDailyRunnerCommand(
  projectDir: string,
  platform: NodeJS.Platform = process.platform,
  pathDirs: readonly string[] = platform === 'win32' ? [] : runnerPathDirs(),
  words = 'daily-runner',
): string {
  const { resolve } = platform === 'win32' ? path.win32 : path.posix;
  const resolved = resolve(projectDir.replace(/\\/g, '/')).replace(/\\/g, '/');
  const defaultRoot = resolve(realpathOrSelf(processHomes().home), HIPPO_DIR).replace(/\\/g, '/');
  const named = resolved !== defaultRoot;
  if (platform === 'win32') {
    return `cd /d "${resolved}" && ${named ? `set "HIPPO_HOME=${resolved}" && ` : ''}hippo ${words}`;
  }
  const dirs = pathDirs.filter(
    (dir) => !dir.includes(':') && !hasUnsafeRunnerPathChars(dir, platform),
  );
  return (
    `cd "${resolved}" && ${named ? `HIPPO_HOME="${resolved}" ` : ''}` +
    `PATH="${[...dirs, '$PATH'].join(':')}" hippo ${words}`
  );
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
export function buildSchtasksCreateArgs(
  taskName: string,
  cmd: string,
  startTime = '06:15',
): string[] {
  return [
    '/create',
    '/tn',
    taskName,
    '/tr',
    buildWindowsTaskRun(cmd),
    '/sc',
    'daily',
    '/st',
    startTime,
    '/f',
  ];
}

const XML_ENTITIES = new Map([
  ['&quot;', '"'],
  ['&apos;', "'"],
  ['&lt;', '<'],
  ['&gt;', '>'],
  ['&amp;', '&'],
]);

/** What `schtasks /query /xml` says a task runs and when, or null when it names no command. */
export function readWindowsTask(
  xml: string,
): { readonly run: string; readonly startTime: string | undefined } | null {
  const text = (tag: string): string | undefined =>
    new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1];
  const command = text('Command');
  if (command === undefined) return null;
  const run = `${command} ${text('Arguments') ?? ''}`.replace(
    /&(?:quot|apos|lt|gt|amp);/g,
    (entity) => XML_ENTITIES.get(entity) ?? entity,
  );
  return { run, startTime: /T(\d\d:\d\d)/.exec(text('StartBoundary') ?? '')?.[1] };
}

// Each release wrote one of these forms; before 1.52.9 the folder had no quotes round it.
const HIPPO_TASK_RUN =
  /^(?:conhost\.exe --headless )?cmd \/c cd \/d [^&]+ && (?:set "HIPPO_HOME=[^&"]+" && )?hippo daily-runner$/;

/** Whether a hippo release wrote what the task runs; any other command is the user's own. */
export function isHippoTaskRun(run: string): boolean {
  return HIPPO_TASK_RUN.test(run.trim());
}

/** Whether both run the same command; schtasks prints letters outside ASCII in the console's code
 * page, so those are not compared. */
export function sameWindowsTaskRun(a: string, b: string): boolean {
  const ascii = (run: string): string => run.replace(/[^ -~]+/g, '?').trim();
  return ascii(a) === ascii(b);
}

function realpathOrSelf(p: string): string {
  return fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p);
}

/** The folder of another store that `run` serves and that may still be in use, or null. */
export function otherStoreInUse(run: string, runnerDir: string): string | null {
  const folder = /cd \/d "([^"]+)"/.exec(run)?.[1];
  if (folder === undefined) return null;
  const comparable = (dir: string): string =>
    path.win32
      .resolve(dir)
      .toLowerCase()
      .replace(/(?:[^ -~]|\?)+/g, '?');
  if (comparable(folder) === comparable(runnerDir)) return null;
  // schtasks garbles letters outside ASCII, so such a folder cannot be looked up and counts as in use.
  return /[^ -~]|\?/.test(folder) || fs.existsSync(folder) ? folder : null;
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
