// The init and setup steps that touch the machine: Codex hooks, the settings.json warning and the
// daily schedule.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
import type { InstallResult } from '../hooks-install/rules/json-hooks.js';
import { CODEX_TRUST_LINE, installJsonHooks } from '../hooks-install/json-hooks.js';
import { envPathDirs, envSkipSchedule, envSystemRoot } from '../../base/util/env.js';
import { errorCode, errorFields, errorMessage, log } from '../../base/util/log.js';
import { packageRoot } from '../../host/package-root.js';
import { processHomes } from '../../host/agent-homes.js';
import { cursorHooksLogPath } from '../hooks-install/rules/shared.js';
import {
  DAILY_TASK_NAME,
  buildDailyRunnerCommand,
  hasUnsafeRunnerPathChars,
  buildSchtasksCreateArgs,
  buildWindowsTaskRun,
  isHippoTaskRun,
  otherStoreInUse,
  quoteInsideWindowsArg,
  readWindowsTask,
  sameWindowsTaskRun,
} from './scheduler.js';

export const RAISED_LIMITS_LINE =
  'Raised the time limits of the hippo hooks in Claude Code settings, so a busy computer does not cut them off';

const inNpxCache = (dir: string): boolean => dir.split(/[\\/]/).includes('_npx');

/** npx puts its cache folder on PATH for one run, so a hook or a daily run that starts `hippo` later
 * would find none; true, after saying so, unless PATH also has an installed hippo. */
export function skipsUnderNpx(
  skipped: string,
  root: string = packageRoot(),
  again = 'hippo init',
): boolean {
  if (!inNpxCache(root)) return false;
  const names = process.platform === 'win32' ? ['hippo.cmd', 'hippo.exe'] : ['hippo'];
  const installed = envPathDirs().some(
    (dir) => !inNpxCache(dir) && names.some((name) => fs.existsSync(path.join(dir, name))),
  );
  if (installed) return false;
  console.log(
    `   This hippo came from npx and is on PATH for this run only, so ${skipped}. ` +
      `Run npm install -g hippo-memory, then ${again} again.`,
  );
  return true;
}

/**
 * Adds hippo's five Codex hooks and says what changed; each install ends on the trust reminder,
 * since Codex skips an untrusted hook.
 */
export function installCodexMemoryHooks(indent: string): void {
  const result = installJsonHooks('codex');
  if (result.invalidJson) {
    console.log(
      `${indent}WARNING: ${result.settingsPath} is not a hooks file hippo can merge into; fix it, then run \`hippo ` +
        `hook install codex\`.`,
    );
    return;
  }
  const added = [
    result.installedUserPromptSubmit ? 'UserPromptSubmit' : '',
    result.installedCompactResume ? 'SessionStart(compact)' : '',
    result.installedPreCompact ? 'PreCompact' : '',
    result.installedPostCompact ? 'PostCompact' : '',
    result.installedReplySave ? 'Stop' : '',
  ].filter(Boolean);
  if (added.length > 0) {
    console.log(
      `${indent}Installed hippo's Codex memory hooks (${added.join(', ')}) in ${result.settingsPath}`,
    );
  } else if (result.leftOut.length === 0) {
    console.log(`${indent}hippo's Codex memory hooks already in ${result.settingsPath}`);
  }
  printLeftOutHooks(result, indent);
  console.log(`${indent}${CODEX_TRUST_LINE}`);
}

/** Adds hippo's three Cursor hooks and says what changed, and where a person sees that they run. */
export function installCursorHooks(indent: string): void {
  const result = installJsonHooks('cursor');
  if (result.invalidJson) {
    console.log(
      `${indent}WARNING: ${result.settingsPath} is not a version 1 hooks file hippo can merge into, so it was left ` +
        'unchanged; fix it, then run `hippo hook install cursor`.',
    );
    return;
  }
  const added = [
    result.installedUserPromptSubmit ? 'beforeSubmitPrompt' : '',
    result.installedSessionEnd ? 'afterAgentResponse' : '',
    result.installedPreCompact ? 'preCompact' : '',
  ].filter(Boolean);
  if (added.length > 0) {
    console.log(
      `${indent}Installed hippo's Cursor hooks (${added.join(', ')}) in ${result.settingsPath}`,
    );
  } else if (result.leftOut.length === 0) {
    console.log(`${indent}hippo's Cursor hooks already in ${result.settingsPath}`);
  }
  printLeftOutHooks(result, indent);
  const log = cursorHooksLogPath(processHomes());
  console.log(`${indent}Each hook that Cursor runs adds a line to ${log}`);
}

/** Wrapping a codex.exe moves it, so a program that starts it by that name no longer finds it. */
export function printMovedCodexExe(backupPath: string | undefined, indent: string): void {
  if (!backupPath?.toLowerCase().endsWith('.exe')) return;
  console.log(
    `${indent}codex.exe is now ${backupPath}; a program that starts codex.exe itself must start that file.`,
  );
}

/** One line for each hook the user removed after an earlier install, which this install left out. */
export function printLeftOutHooks(
  result: Pick<InstallResult, 'target' | 'settingsPath' | 'leftOut'>,
  indent: string,
): void {
  for (const marker of result.leftOut) {
    console.log(
      `${indent}Left out the \`${marker}\` hook you removed from ${result.settingsPath}; ` +
        `\`hippo hook install ${result.target} --force\` adds it back.`,
    );
  }
}

/**
 * The one line init, hook install, hook uninstall and setup print when Claude Code's
 * settings.json is not JSON hippo can edit and so was left unchanged; true when it printed. */
export function warnClaudeSettingsUnusable(
  result: Pick<InstallResult, 'settingsPath' | 'invalidJson'>,
  indent: string,
  action: 'install' | 'uninstall' = 'install',
): boolean {
  if (!result.invalidJson) return false;
  console.log(
    `${indent}WARNING: ${result.settingsPath} is not a JSON object hippo can merge into, so it was left unchanged; ` +
      `fix it, then run \`hippo hook ${action} claude-code\`.`,
  );
  return true;
}

/**
 * Machine-level daily runner sweeping all registered workspaces: user crontab on Linux/macOS, a
 * scheduled task on Windows; skips if installed.
 */
/**
 * Bound on each schtasks and crontab call, so a scheduler that never answers cannot hang `hippo
 * init` or `hippo setup`.
 */
const SCHEDULER_CALL_TIMEOUT_MS = 30_000;
// Piped stderr stands in for `2>nul` and `2>/dev/null`, so no shell is needed to keep the
// scheduler's complaints off the terminal.
const SCHEDULER_CALL: ExecFileSyncOptionsWithStringEncoding = {
  encoding: 'utf-8',
  stdio: 'pipe',
  windowsHide: true,
  timeout: SCHEDULER_CALL_TIMEOUT_MS,
};

/** Runs one scheduler program from argv with no shell; tests hand in a stand-in so no real
 * schtasks or crontab runs. */
export type RunProgram = (
  file: string,
  args: readonly string[],
  opts: ExecFileSyncOptionsWithStringEncoding,
) => string;

/**
 * Node kills a child at its timeout and reports ETIMEDOUT; every other failure here means the
 * scheduler refused or is missing.
 */
function schedulerTimedOut<E>(err: E): boolean {
  return errorCode(err) === 'ETIMEDOUT';
}

function warnSchedulerTimedOut(command: string): void {
  console.log(
    `   ${command} did not answer within ${SCHEDULER_CALL_TIMEOUT_MS / 1000} s and was stopped, so the daily runner ` +
      `is not scheduled.`,
  );
}

export function setupDailySchedule(
  globalRoot: string,
  run: RunProgram = execFileSync,
  platform: NodeJS.Platform = process.platform,
): void {
  // Checked here, not per caller, so init, init --scan and setup all honour it.
  if (envSkipSchedule()) {
    console.log('   HIPPO_SKIP_SCHEDULE=1, so the machine-level daily runner was not scheduled.');
    return;
  }
  if (skipsUnderNpx('the daily runner was not scheduled')) return;
  const isWindows = platform === 'win32';
  // The path rules follow the platform being scheduled for, so a Windows root is never judged by
  // POSIX rules.
  const runnerDir = (isWindows ? path.win32 : path.posix).resolve(globalRoot);
  if (hasUnsafeRunnerPathChars(runnerDir, platform)) {
    console.log(`   Skipping schedule: runner path contains unsafe characters.`);
    return;
  }
  const taskName = DAILY_TASK_NAME;

  if (isWindows) scheduleOnWindows(taskName, runnerDir, run);
  else scheduleOnCrontab(taskName, buildDailyRunnerCommand(runnerDir, platform), run);
}

/** One task serves the whole PC: a command of the user's own stays, and an init with another HIPPO_HOME
 * must not take the task from its store. True, after saying so, when `run` is left alone. */
function leftAlone(taskName: string, run: string, runnerDir: string): boolean {
  const ours = isHippoTaskRun(run);
  const other = ours ? otherStoreInUse(run, runnerDir) : null;
  if (ours && other === null) return false;
  console.log(
    other === null
      ? `   The task ${taskName} runs a command that hippo did not write, so it was left alone.`
      : `   The daily task ${taskName} runs for the store in ${other}, so it was left alone.`,
  );
  const wish = other === null ? 'let hippo write it' : `move it to ${runnerDir}`;
  console.log(
    `   To ${wish}, delete it and run hippo init again: schtasks /delete /tn "${taskName}" /f`,
  );
  return true;
}

function scheduleOnWindows(taskName: string, runnerDir: string, run: RunProgram): void {
  const cmd = buildDailyRunnerCommand(runnerDir, 'win32');
  const wanted = buildWindowsTaskRun(cmd);
  let old: ReturnType<typeof readWindowsTask> = null;
  try {
    const xml = run('schtasks', ['/query', '/tn', taskName, '/xml'], SCHEDULER_CALL);
    old = readWindowsTask(xml);
    // Already scheduled, or a task whose command cannot be read and so is left alone.
    if (old === null ? xml !== '' : sameWindowsTaskRun(old.run, wanted)) return;
  } catch (err) {
    if (schedulerTimedOut(err)) {
      // An unanswered query may hide an existing task, so nothing is created over it.
      console.log(
        `   schtasks /query did not answer within ${SCHEDULER_CALL_TIMEOUT_MS / 1000} s and was stopped, so Task ` +
          `Scheduler was not changed; run hippo init again, or check for the task ${taskName}.`,
      );
      return;
    }
    // Any other non-zero exit means the task does not exist yet, so it is created below.
  }
  if (old !== null && leftAlone(taskName, old.run, runnerDir)) return;

  try {
    run('schtasks', buildSchtasksCreateArgs(taskName, cmd, old?.startTime), SCHEDULER_CALL);
    if (old === null) {
      console.log(
        `   Scheduled machine-level daily runner (6:15am) via Task Scheduler: ${taskName}`,
      );
      return;
    }
    console.log(`   Updated the task ${taskName} in Task Scheduler (the command changed).`);
    console.log(`   was: ${old.run}`);
    console.log(`   now: ${wanted}`);
  } catch (err) {
    if (schedulerTimedOut(err)) warnSchedulerTimedOut('schtasks /create');
    // No admin rights or schtasks unavailable, fall back to printing instructions
    console.log(`   To schedule the machine-level daily runner, run:`);
    console.log(
      `   schtasks /create /tn "${taskName}" /tr "${quoteInsideWindowsArg(wanted)}" /sc daily /st ` +
        `06:15`,
    );
  }
}

/** `crontab -l` exits 1 with "no crontab for <user>" when the user has none yet. */
function hasNoCrontabYet<E>(err: E): boolean {
  return (
    err instanceof Error &&
    'status' in err &&
    err.status === 1 &&
    'stderr' in err &&
    /no crontab for/i.test(String(err.stderr))
  );
}

/** The user's crontab; a user with none has an empty one, and any other failure throws. */
function readCrontab(run: RunProgram): string {
  try {
    return run('crontab', ['-l'], SCHEDULER_CALL);
  } catch (err) {
    if (hasNoCrontabYet(err)) return '';
    throw err;
  }
}

const dailyCronLine = (cmd: string, marker: string): string => `15 6 * * * ${cmd} ${marker}`;

// The five schedule fields or an @macro, with any leading blanks.
const CRON_SCHEDULE = /^\s*(?:@\S+|\S+(?:\s+\S+){4})(?=\s|$)/;

/** Best effort shell scan: false when `text` ends inside a quote, where a marker is another job's data. */
function outsideQuotes(text: string): boolean {
  let open = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (open === `'`) open = c === `'` ? '' : open;
    else if (c === '\\') i++;
    else if (open === '"') open = c === '"' ? '' : open;
    else if (c === `'` || c === '"') open = c;
  }
  return open === '';
}

/** Where `marker` stands in `line` as a whole token outside quotes, or -1; `<marker>-old` is another name. */
function markerAt(line: string, marker: string): number {
  const blankOrEdge = (i: number): boolean => i < 0 || i >= line.length || /\s/.test(line[i]);
  const isOurs = (at: number): boolean =>
    blankOrEdge(at - 1) && blankOrEdge(at + marker.length) && outsideQuotes(line.slice(0, at));
  for (let at = line.indexOf(marker); at >= 0; at = line.indexOf(marker, at + 1)) {
    if (isOurs(at)) return at;
  }
  return -1;
}

/** `line` with its command replaced by `cmd`, schedule and marker kept; null when it has no schedule. */
function withCommand(line: string, at: number, cmd: string): string | null {
  const schedule = CRON_SCHEDULE.exec(line)?.[0];
  if (schedule === undefined || at < schedule.length) return null;
  return line.slice(schedule.length, at).trim() === cmd
    ? line
    : `${schedule} ${cmd} ${line.slice(at)}`;
}

type CrontabPlan =
  | { readonly kind: 'keep' }
  | { readonly kind: 'unreadable'; readonly line: string }
  | { readonly kind: 'write'; readonly text: string; readonly said: readonly string[] };

function appendEntry(existing: string, marker: string, cmd: string): CrontabPlan {
  // A user with no crontab yet gets the line alone, with no blank line above it.
  const kept = existing.trimEnd();
  return {
    kind: 'write',
    text: `${kept === '' ? '' : `${kept}\n`}${dailyCronLine(cmd, marker)}\n`,
    said: ['   Scheduled machine-level daily runner (6:15am) via crontab'],
  };
}

/**
 * What to do with the user's crontab so it holds exactly one active line for the daily runner.
 * Every other line is kept as it was, line endings included.
 */
function reconcileCrontab(existing: string, marker: string, cmd: string): CrontabPlan {
  const lines = existing.split('\n');
  const isEntry = (line: string): boolean => !/^\s*#/.test(line) && markerAt(line, marker) >= 0;
  const [first, ...extra] = lines.flatMap((line, i) => (isEntry(line) ? [i] : []));
  if (first === undefined) return appendEntry(existing, marker, cmd);
  const old = lines[first];
  const fresh = withCommand(old, markerAt(old, marker), cmd);
  if (fresh === null) return { kind: 'unreadable', line: old.trim() };
  if (fresh === old && extra.length === 0) return { kind: 'keep' };
  const said = [
    ...(fresh === old
      ? []
      : [
          '   Updated the daily runner entry in your crontab (the command changed).',
          `   was: ${old.trimEnd()}`,
          `   now: ${fresh.trimEnd()}`,
        ]),
    ...extra.flatMap((i) => [
      '   Removed a duplicate daily runner entry from your crontab:',
      `   ${lines[i].trimEnd()}`,
    ]),
  ];
  const text = lines
    .map((line, i) => (i === first ? fresh : line))
    .filter((_, i) => !extra.includes(i))
    .join('\n');
  return { kind: 'write', text: text.endsWith('\n') ? text : `${text}\n`, said };
}

function scheduleOnCrontab(taskName: string, cmd: string, run: RunProgram): void {
  const marker = `# hippo:${taskName}`;
  try {
    const plan = reconcileCrontab(readCrontab(run), marker, cmd);
    if (plan.kind === 'keep') return; // already scheduled
    if (plan.kind === 'unreadable') {
      log.warn(
        `install: the daily runner line in your crontab is not a cron schedule hippo can read, so it was left as it ` +
          `is: ${plan.line}`,
      );
      return;
    }
    run('crontab', ['-'], { ...SCHEDULER_CALL, input: plan.text });
    for (const line of plan.said) console.log(line);
  } catch (err) {
    if (schedulerTimedOut(err)) warnSchedulerTimedOut('crontab');
    log.warn(
      `install: crontab could not be read or written, so the daily runner is not scheduled: ${errorMessage(err)}`,
      errorFields(err),
    );
    // No permission or no crontab program: print the line for the user to add by hand.
    console.log(`   To schedule the machine-level daily runner, add to crontab (crontab -e):`);
    console.log(`   ${dailyCronLine(cmd, marker)}`);
  }
}

const CONNECT_MARKER = '# hippo:hippo-connect';
const RUN_VALUE = [
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
  '/v',
  'hippo-connect',
];
// Windows does not run a longer value.
const RUN_VALUE_MAX = 260;

/** Starts the chat server of `home` at each sign-in, or with `on` false no longer. Returns what the person must know
 * when that did not work, else ''. */
export function startAtSignIn(
  home: string,
  on: boolean,
  run: RunProgram,
  platform: NodeJS.Platform,
): string {
  const failed = on
    ? 'After a restart of this PC the connection does not come back by itself: run the same command again.'
    : 'The start at sign-in could not be taken away. It does nothing while no app is connected.';
  if (envSkipSchedule()) return `HIPPO_SKIP_SCHEDULE=1. ${failed}`;
  const command = buildDailyRunnerCommand(home, platform, undefined, 'connect --serve');
  const line = `${command} >> connect.log 2>&1`;
  const value = buildWindowsTaskRun(line);
  const isWindows = platform === 'win32';
  const tooLong = isWindows && value.length > RUN_VALUE_MAX;
  if (hasUnsafeRunnerPathChars(home, platform) || tooLong) return failed;
  try {
    if (isWindows) {
      const args = on
        ? ['add', ...RUN_VALUE, '/t', 'REG_SZ', '/d', value, '/f']
        : ['delete', ...RUN_VALUE, '/f'];
      run(
        path.win32.join(envSystemRoot() ?? 'C:\\Windows', 'System32', 'reg.exe'),
        args,
        SCHEDULER_CALL,
      );
      return '';
    }
    const old = readCrontab(run);
    const isOurs = (text: string): boolean =>
      !/^\s*#/.test(text) && markerAt(text, CONNECT_MARKER) >= 0;
    const others = old
      .split('\n')
      .filter((text) => !isOurs(text))
      .join('\n');
    const kept = others === '' || others.endsWith('\n') ? others : `${others}\n`;
    const input = on ? `${kept}@reboot ${line} ${CONNECT_MARKER}\n` : kept;
    if (input !== old) run('crontab', ['-'], { ...SCHEDULER_CALL, input });
    return '';
  } catch (err) {
    log.debug(`the start at sign-in: ${errorMessage(err)}`, errorFields(err));
    // reg.exe fails too for a value that is gone already.
    return isWindows && !on ? '' : failed;
  }
}
