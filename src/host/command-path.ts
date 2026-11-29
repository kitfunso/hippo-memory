import * as fs from 'node:fs';
import * as path from 'node:path';
import { ignoringCodes, PATH_UNREADABLE } from '../base/util/expected-errors.js';

const WIN32_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/;
const ANY_EXECUTE_BIT = 0o111;
const DIRECT_EXTS = ['.com', '.exe'];
const DEFAULT_DIRECT_EXTS: readonly string[] = ['.COM', '.EXE'];
const SKIPPED_ON_PATH = [...PATH_UNREADABLE, 'UNKNOWN'];

/** The PATH folders and extensions one lookup tries; the caller reads them from its environment. */
export interface PathSearch {
  readonly dirs: readonly string[];
  readonly exts: readonly string[];
  readonly platform: NodeJS.Platform;
}

/** The extensions a program can start with when no shell runs it: `.COM` and `.EXE` from PATHEXT in
 * its order on win32, else the bare name. */
export function directExts(
  platform: NodeJS.Platform,
  pathExt: string | undefined,
): readonly string[] {
  if (platform !== 'win32') return [''];
  const exts = (pathExt ?? '').split(';').filter((ext) => DIRECT_EXTS.includes(ext.toLowerCase()));
  return exts.length > 0 ? exts : DEFAULT_DIRECT_EXTS;
}

function isAbsoluteDir(dir: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? WIN32_ABSOLUTE.test(dir) : dir.startsWith('/');
}

function isProgram(file: string, platform: NodeJS.Platform): boolean {
  const stat = ignoringCodes(SKIPPED_ON_PATH, () => fs.statSync(file, { throwIfNoEntry: false }));
  if (stat?.isFile() !== true) return false;
  return platform === 'win32' || (stat.mode & ANY_EXECUTE_BIT) !== 0;
}

/** The first file `name` + an extension names in an absolute PATH folder, which is never one the
 * working folder can reach; null when none does. A PATH folder that cannot be read is skipped. */
export function findOnPath(name: string, search: PathSearch): string | null {
  const { join } = search.platform === 'win32' ? path.win32 : path.posix;
  for (const dir of search.dirs) {
    if (!isAbsoluteDir(dir, search.platform)) continue;
    for (const ext of search.exts) {
      const file = join(dir, name + ext);
      if (isProgram(file, search.platform)) return file;
    }
  }
  return null;
}
