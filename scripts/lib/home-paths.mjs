// Finds a path into one person's home folder, which publishes that person's account name, and writes it as ~/.

import * as os from 'node:os';
import * as path from 'node:path';

// Names that stand for nobody in particular.
const ALLOWED = new Set(['you', 'me', 'user', 'runner', 'runneradmin', 'node', 'u', 'alice']);

// A JSON string writes a line break as two characters, so the letter before a path can be an escape.
const ESCAPE = String.raw`(?<=\\[nrt])`;
const SEP = String.raw`[\\/]+`;
// A rooted form after a path or a word is a folder inside something else, such as ~/home or src/home.
const ROOT = String.raw`(?:${ESCAPE}|(?<![\p{L}\p{N}.~\\/})%]))`;
const DRIVE = String.raw`(?:${ESCAPE}|(?<![\p{L}\p{N}]))[A-Za-z]:${SEP}[Uu]sers`;
// Git Bash writes /c/Users, WSL writes /mnt/c/Users.
const MOUNTED = String.raw`${ROOT}(?:${SEP}mnt)?${SEP}[A-Za-z]${SEP}[Uu]sers`;
// Lower-case users is left out here: it is a common web route.
const ROOTED = String.raw`${ROOT}${SEP}(?:Users|home)`;
// A name starts with a letter or digit, so <name>, $USER and {user} are placeholders, not people.
const NAME = String.raw`[\p{L}\p{N}_](?:[\p{L}\p{N}._-]*[\p{L}\p{N}_])?`;
const HOME = new RegExp(String.raw`(?:${DRIVE}|${MOUNTED}|${ROOTED})${SEP}(${NAME})`, 'gu');

/** The home paths in `text` that name a person, each as written up to the name. */
export function homePaths(text) {
  // Every form names one of these folders, and the pattern below is slow on a large change.
  if (!/sers|home/.test(text)) return [];
  return [...text.matchAll(HOME)].filter((m) => !ALLOWED.has(m[1].toLowerCase().replace(/_+$/, ''))).map((m) => m[0]);
}

/** `file` as a result file may name it: an absolute path under the home folder becomes ~/..., others stay. */
export function homeLabel(file, home = os.homedir(), paths = path) {
  if (!paths.isAbsolute(file)) return file;
  const rest = paths.relative(home, file);
  const outside = rest === '..' || rest.startsWith(`..${paths.sep}`) || paths.isAbsolute(rest);
  return outside ? file : `~/${rest.split(paths.sep).join('/')}`;
}

/** The path a `homeLabel` stands for on this machine; any other label is already a path. */
export const fromHomeLabel = (label) => (label.startsWith('~/') ? path.join(os.homedir(), label.slice(2)) : label);
