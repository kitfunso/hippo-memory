// git as a child process: the one GitRunner that starts a process; the roots hand it down.
import { execFile, execFileSync, type ExecFileSyncOptions } from 'node:child_process';
import type { GitCall, GitResult, GitRunner, GitStarter } from '../base/ports/git.js';
import { envCommandDirs, envPathExt } from '../base/util/env.js';
import { errorClassFields, errorCode, errorMessage, log } from '../base/util/log.js';
import { directExts, findOnPath } from '../host/command-path.js';

const STDIO = { drop: ['pipe', 'pipe', 'ignore'], keep: ['pipe', 'pipe', 'pipe'] } as const;

let found: { readonly key: string; readonly file: string } | undefined;

function gitOnPath(): string | null {
  const dirs = envCommandDirs();
  const key = `${dirs.join('\0')}\0\0${envPathExt() ?? ''}`;
  if (found?.key === key) return found.file;
  const file = findOnPath('git', {
    dirs,
    exts: directExts(process.platform, envPathExt()),
    platform: process.platform,
  });
  found = file === null ? undefined : { key, file };
  return file;
}

function gitNotOnPath(args: readonly string[]): Error {
  return Object.assign(new Error('spawnSync git ENOENT'), {
    code: 'ENOENT',
    syscall: 'spawnSync git',
    path: 'git',
    spawnargs: [...args],
  });
}

function optionalOptions(call: GitCall): ExecFileSyncOptions {
  const options: ExecFileSyncOptions = {};
  // Keys stay absent rather than undefined: an undefined maxBuffer would lift node's default cap.
  if (call.cwd !== undefined) options.cwd = call.cwd;
  if (call.maxBuffer !== undefined) options.maxBuffer = call.maxBuffer;
  if (call.stderr !== undefined) options.stdio = [...STDIO[call.stderr]];
  if (call.input !== undefined) options.input = call.input;
  return options;
}

/** execFileSync puts git's exit code on its error as `status`, execFile as `code`; a kill or a
 * failed start leaves none. */
function exitStatus(error: Error): number | null {
  const status = 'status' in error ? error.status : 'code' in error ? error.code : null;
  return Number.isInteger(status) ? Number(status) : null;
}

function failure(error: Error): GitResult {
  if (errorCode(error) === 'ENOENT') found = undefined;
  return { ok: false, status: exitStatus(error), error };
}

// A folder's git config may name a file monitor, a command git would start; with it off, a written index would
// also lose the monitor's data, so git writes none here.
const READ_ONLY_FLAGS = ['--no-optional-locks', '-c', 'core.fsmonitor=false'] as const;

export const processGit: GitRunner & GitStarter = {
  run(args, call) {
    try {
      const file = gitOnPath();
      if (file === null) return { ok: false, status: null, error: gitNotOnPath(args) };
      return {
        ok: true,
        stdout: execFileSync(file, [...READ_ONLY_FLAGS, ...args], {
          ...optionalOptions(call),
          encoding: 'utf8',
          timeout: call.timeoutMs,
          windowsHide: true,
        }),
      };
    } catch (err) {
      return failure(err instanceof Error ? err : new Error(errorMessage(err)));
    }
  },
  start(args, call) {
    return new Promise<GitResult>((resolve, reject) => {
      const file = gitOnPath();
      if (file === null) throw gitNotOnPath(args);
      const fixed = { encoding: 'utf8', timeout: call.timeoutMs, windowsHide: true } as const;
      const options = { ...optionalOptions(call), ...fixed };
      const child = execFile(file, [...READ_ONLY_FLAGS, ...args], options, (err, stdout) =>
        err === null ? resolve({ ok: true, stdout }) : reject(err),
      );
      // A git that ended early closes the pipe; its exit says why.
      child.stdin?.on('error', (err) => log.debug('git: input not read', errorClassFields(err)));
      child.stdin?.end(call.input);
    }).catch(failure);
  },
};
