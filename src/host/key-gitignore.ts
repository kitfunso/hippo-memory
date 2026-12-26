// A store folder can sit inside a user's repo, so the live server key and the raw chat must never be
// committable.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { errorCode, errorFields, errorMessage, log } from '../base/util/log.js';

const IGNORE_FILE = '.gitignore';
const KEY_LINE = 'server.key';

/** True when the file's own rules leave `server.key` ignored. Git lets the last matching rule
 * win, so a `!` line below the key line could undo it; any such line counts as a negation. */
function keyIgnored(text: string, name: string): boolean {
  const lines = text.split(/\r?\n/);
  for (let at = lines.length - 1; at >= 0; at--) {
    // Git trims only trailing spaces; a leading space or a trailing tab stays part of the pattern.
    const line = (lines[at] ?? '').replace(/ +$/, '');
    if (line === '' || line.startsWith('#')) continue;
    if (line.startsWith('!')) return false;
    if (line === name) return true;
  }
  return false;
}

/** The file's text, or '' when it does not exist yet. */
function readIfPresent(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return '';
    throw err;
  }
}

/** Makes `<hippoRoot>/.gitignore` end up ignoring `server.key`: creates the file, or appends the
 * line when no later rule already settles it, and leaves every other line as it is. */
export function ensureKeyGitignored(hippoRoot: string, name: string = KEY_LINE): void {
  const file = path.join(hippoRoot, IGNORE_FILE);
  fs.mkdirSync(hippoRoot, { recursive: true });
  // A file that already ignores the key needs only read access, so a read-only one still serves.
  if (keyIgnored(readIfPresent(file), name)) return;
  // One open serves the read and the append, so the file cannot be swapped between the two.
  const fd = fs.openSync(file, 'a+');
  try {
    const bytes = Buffer.alloc(fs.fstatSync(fd).size);
    const read = fs.readSync(fd, bytes, 0, bytes.length, 0);
    const current = bytes.subarray(0, read).toString('utf8');
    if (keyIgnored(current, name)) return;
    const joiner = current === '' || current.endsWith('\n') ? '' : '\n';
    fs.writeSync(fd, `${joiner}${name}\n`);
  } finally {
    fs.closeSync(fd);
  }
}

/** The database, its backups, the task buffer and the rule page hold what was typed; the markdown
 * files are the copy to commit. A file that cannot be written is logged, and the store still opens. */
export function ignoreRawFiles(hippoRoot: string): void {
  try {
    for (const name of [
      'hippo.db*',
      'backups/',
      'buffer/active-task*.md',
      'vector-graph-*.bin',
      'sleep.lock.db*',
      'rule-page.json*',
    ]) {
      ensureKeyGitignored(hippoRoot, name);
    }
  } catch (err) {
    log.warn(
      `could not add the database to ${hippoRoot}/.gitignore: ${errorMessage(err)}`,
      errorFields(err),
    );
  }
}
