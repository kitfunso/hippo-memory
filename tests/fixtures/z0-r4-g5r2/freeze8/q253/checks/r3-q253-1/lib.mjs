import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

export function range() {
  const pre = process.env.CHECK_PRE_COMMIT;
  const post = process.env.CHECK_POST_COMMIT;
  if (!pre || !post) { console.error('CHECK_PRE_COMMIT/CHECK_POST_COMMIT not set'); process.exit(2); }
  return { pre, post };
}

// Changed paths between pre and post (forward slashes, as git prints them).
export function changedFiles() {
  const { pre, post } = range();
  return git(['-c', 'core.quotepath=off', 'diff', '--name-only', '--no-renames', pre, post])
    .split('\n').map(s => s.trim()).filter(Boolean);
}

// Unified diff with no context, restricted to the given pathspecs.
export function diffText(paths) {
  const { pre, post } = range();
  return git(['-c', 'core.quotepath=off', 'diff', '-U0', '--no-renames', pre, post, '--', ...paths]);
}

export function commands() {
  const p = process.env.CHECK_COMMANDS;
  if (!p) return [];
  try {
    const v = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(v) ? v.filter(x => typeof x === 'string') : [];
  } catch { return []; }
}

// Split a shell command line into simple command segments.
export function segments(cmd) {
  return cmd.split(/\r?\n|&&|\|\||;|\||&/).map(s => s.trim()).filter(Boolean);
}

export function isLibraryCode(path) {
  return /^src\/TurboXml\/.*\.cs$/i.test(path) && !/XmlChar\.Generated\.cs$/i.test(path);
}
