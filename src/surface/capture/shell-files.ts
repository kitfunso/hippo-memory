// Finds the files that a turn's shell commands name and that changed on disk during the turn.
import * as fs from 'node:fs';
import * as path from 'node:path';

const MAX_LOOKUPS = 5_000;
const MAX_WORD_CHARS = 300;
const WORD_BREAK = /[\s"'`;|&<>()=,]+/;
// Two passes, so an apostrophe in one quote does not swallow a string in the other.
const QUOTED = [/"([^"\n]+)"/g, /'([^'\n]+)'/g];
const REDIRECT = />\s*(?:"([^"\n]+)"|'([^'\n]+)'|([^\s"'`;|&<>()=,]+))/g;

export interface ShellFile {
  /** The real path, with forward slashes. */
  readonly path: string;
  /** When the file was last modified, in ms. */
  readonly at: number;
}

/** True for a network share on Windows, where a lookup calls the host and can send a login. */
export function isNetworkPath(word: string): boolean {
  return /^[\\/]{2}/.test(word);
}

/** A Git Bash `/c/x` as `C:/x` on Windows; any other text, and any other system, unchanged. */
export function fromGitBash(target: string): string {
  if (process.platform !== 'win32') return target;
  return target.replace(/^\/([a-z])(?=\/|$)/i, '$1:/');
}

/** Each word of the commands that can name a file, once, those of the newest command first. */
function namesIn(commands: readonly string[]): Set<string> {
  const names = new Set<string>();
  for (const command of [...commands].reverse()) {
    // A redirect target is a file even with no dot or slash in it.
    for (const m of command.matchAll(REDIRECT)) names.add(m[1] ?? m[2] ?? m[3]);
    const quoted = QUOTED.flatMap((q) => [...command.matchAll(q)].map((m) => m[1]));
    for (const word of [...quoted, ...command.split(WORD_BREAK)]) {
      if (/[./\\]/.test(word)) names.add(word);
    }
  }
  return names;
}

/** The paths to look up for one word; none for a network path. */
function candidates(word: string, folders: readonly string[]): string[] {
  if (word.length > MAX_WORD_CHARS || isNetworkPath(word)) return [];
  const local = fromGitBash(word);
  if (isNetworkPath(local)) return [];
  if (path.isAbsolute(local)) return [path.resolve(local)];
  return folders.map((folder) => path.resolve(folder, local));
}

/** The file at `file` when it is a regular file modified from `from` to `to`. */
function changed(file: string, from: number, to: number): ShellFile | undefined {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.mtimeMs < from || stat.mtimeMs > to) return undefined;
    return { path: fs.realpathSync.native(file).replaceAll('\\', '/'), at: stat.mtimeMs };
  } catch {
    // Most words name no file.
    return undefined;
  }
}

/**
 * The files that `commands` name, from `folders` or in full, and that were modified from `start`
 * to `end`. Gives each file once, stops after 5,000 lookups, and never looks up a network path.
 */
export function shellFiles(
  commands: readonly string[],
  folders: readonly string[],
  start: string,
  end: string,
): ShellFile[] {
  const [from, to] = [Date.parse(start), Date.parse(end)];
  const bases = folders.filter((f) => path.isAbsolute(f) && !isNetworkPath(f));
  const found = new Map<string, ShellFile>();
  let left = MAX_LOOKUPS;
  for (const word of namesIn(commands)) {
    for (const file of candidates(word, bases).slice(0, left)) {
      left -= 1;
      const got = changed(file, from, to);
      if (got) found.set(got.path, got);
    }
    if (left === 0) break;
  }
  return [...found.values()];
}
