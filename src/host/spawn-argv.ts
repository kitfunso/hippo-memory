// Starting a command from an argv list with no shell, Windows .cmd and .bat shims included, so no
// argument is ever parsed as shell syntax.
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { errorFields, errorMessage, log } from '../base/util/log.js';
import { envCommandDirs, envPathExt, envSystemRoot } from '../base/util/env.js';
import { findOnPath, notFoundError } from './command-path.js';
import { isFile } from './real-path.js';

/** Quotes one cmd.exe argument; each `%` leaves the quotes as `^%`, so no %NAME% pair can
 * expand. */
export function quoteCmdArg(arg: string): string {
  // cmd.exe ends the command line at CR or LF, so what follows would run as a new command.
  if (/[\r\n]/.test(arg)) {
    throw new Error('cmd.exe argument contains a CR or LF, which would start a new command');
  }
  if (arg.length === 0) return '""';
  if (!/[ \t"&()^<>|%!]/.test(arg)) return arg;
  // MSVCRT reads a backslash run as literal only when no quote follows it, so a run before a quote
  // or the closing quote is doubled.
  const quoted = arg.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, '$1$1');
  return `"${quoted.replace(/%/g, '"^%"')}"`;
}

// Always quoted, since `,` `;` `=` end an unquoted first token; `%` escaped as in quoteCmdArg.
function quoteCmdProgram(shimPath: string): string {
  return `"${shimPath.replace(/%/g, '"^%"')}"`;
}

/** cmd.exe arguments that run a .cmd or .bat shim with every forwarded argument delivered
 * verbatim. */
export function cmdShimArgs(shimPath: string, forwardArgs: readonly string[]): string[] {
  const command = [quoteCmdProgram(shimPath), ...forwardArgs.map(quoteCmdArg)].join(' ');
  // The line is already quoted for cmd.exe, so Node must not quote it again; /s strips the outer
  // pair.
  return ['/d', '/v:off', '/s', '/c', `"${command}"`];
}

// npm writes `"$basedir/node_modules/<pkg>/<file>.js"` into the .ps1 shim of every package that
// ships a Node script.
const NPM_SHIM_ENTRY = /\$basedir[\\/](node_modules[\\/][^"'\r\n]+?\.[cm]?js)["']/;

/** The JS file an npm .ps1 shim runs, so the caller can start Node on it with no PowerShell.
 * Null when the shim is unreadable, names no script, or names one that is not a file under the
 * shim's own folder. */
export function npmShimEntry(shimPath: string): string | null {
  let text: string;
  try {
    text = fs.readFileSync(shimPath, 'utf8');
  } catch (err) {
    log.warn(`cannot read the shim ${shimPath}: ${errorMessage(err)}`, errorFields(err));
    return null;
  }
  // Split on either slash, so the shim parses the same on every platform, not only where `\` is a
  // separator.
  const segments = NPM_SHIM_ENTRY.exec(text)?.[1]?.split(/[\\/]/);
  if (segments === undefined) return null;
  const dir = path.dirname(shimPath);
  const entry = path.resolve(dir, ...segments);
  return !path.relative(dir, entry).startsWith('..') && isFile(entry) ? entry : null;
}

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const SPAWNABLE_EXTS = ['.com', '.exe', '.bat', '.cmd'];
const CMD_SHIM_EXTS = ['.bat', '.cmd'];

function spawnableExts(): string[] {
  const listed = (envPathExt() ?? DEFAULT_PATHEXT)
    .split(';')
    .filter((ext) => SPAWNABLE_EXTS.includes(ext.toLowerCase()));
  return listed.length > 0 ? listed : DEFAULT_PATHEXT.split(';');
}

function resolveWindowsCommand(command: string): string | null {
  const types = spawnableExts();
  const exts = SPAWNABLE_EXTS.includes(path.extname(command).toLowerCase())
    ? ['', ...types]
    : types;
  if (hasFolder(command)) return exts.map((ext) => command + ext).find(isFile) ?? null;
  return findOnPath(command, { dirs: envCommandDirs(), exts, platform: 'win32' });
}

function hasFolder(command: string): boolean {
  return process.platform === 'win32' ? /[\\/]/.test(command) : command.includes('/');
}

export function resolveCommand(command: string): string | null {
  if (process.platform === 'win32') return resolveWindowsCommand(command);
  return findOnPath(command, {
    dirs: envCommandDirs(),
    exts: [''],
    platform: process.platform,
  });
}

function cmdExe(): string {
  const systemRoot = envSystemRoot();
  if (systemRoot === undefined || !path.win32.isAbsolute(systemRoot)) {
    throw notFoundError('cmd.exe');
  }
  return path.win32.join(systemRoot, 'System32', 'cmd.exe');
}

/**
 * Spawns argv[0] with the rest as its arguments and no shell. Node refuses to start a .cmd or
 * .bat without one (CVE-2024-27980), so on win32 such a shim runs through cmd.exe with every
 * argument quoted for it. */
export function spawnArgv(argv: readonly string[], options: SpawnOptions): ChildProcess {
  const [command, ...args] = argv;
  if (command === undefined || command.length === 0) {
    throw new RangeError('spawnArgv needs a command: argv is empty');
  }
  const spawnOptions: SpawnOptions = {
    ...options,
    windowsHide: options.windowsHide ?? true,
    shell: false,
  };
  if (process.platform === 'win32') {
    const resolved = resolveWindowsCommand(command);
    if (resolved === null) {
      if (!hasFolder(command)) throw notFoundError(command);
    } else if (CMD_SHIM_EXTS.includes(path.extname(resolved).toLowerCase())) {
      return spawn(cmdExe(), cmdShimArgs(resolved, args), {
        ...spawnOptions,
        windowsVerbatimArguments: true,
      });
    } else {
      return spawn(resolved, args, spawnOptions);
    }
  } else if (!hasFolder(command)) {
    const resolved = resolveCommand(command);
    if (resolved === null) throw notFoundError(command);
    return spawn(resolved, args, spawnOptions);
  }
  return spawn(command, args, spawnOptions);
}
