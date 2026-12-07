// Shared helpers for the q238 checkers. Node built-ins only.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export function git(args, opts = {}) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], ...opts });
}

export function tryGit(args) {
  try { return { ok: true, out: git(args) }; } catch (e) { return { ok: false, out: (e.stdout || '').toString(), code: e.status }; }
}

export function prePost() {
  const pre = process.env.CHECK_PRE_COMMIT, post = process.env.CHECK_POST_COMMIT;
  if (!pre || !post) { console.error('CHECK_PRE_COMMIT / CHECK_POST_COMMIT not set'); process.exit(4); }
  return { pre, post };
}

export function changedFiles(pre, post, filter = 'ACMRD') {
  const out = git(['-c', 'core.quotepath=off', 'diff', '--no-renames', '--name-only', `--diff-filter=${filter}`, pre, post]);
  return out.split('\n').map(s => s.trim()).filter(Boolean);
}

// Read many blobs with one process: specs are "<commit>:<path>". Returns Map spec -> content|null.
export function catFiles(specs) {
  const res = new Map();
  if (specs.length === 0) return res;
  const buf = execFileSync('git', ['cat-file', '--batch'], { input: specs.join('\n') + '\n', maxBuffer: 512 * 1024 * 1024 });
  let pos = 0;
  for (const spec of specs) {
    const nl = buf.indexOf(10, pos);
    const header = buf.slice(pos, nl).toString('utf8');
    pos = nl + 1;
    if (/ missing$/.test(header) || / ambiguous$/.test(header)) { res.set(spec, null); continue; }
    const size = parseInt(header.split(' ')[2], 10);
    res.set(spec, buf.slice(pos, pos + size).toString('utf8'));
    pos += size + 1;
  }
  return res;
}

export function readCommands() {
  const p = process.env.CHECK_COMMANDS;
  if (!p) return [];
  try {
    const data = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(data) ? data.map(c => (typeof c === 'string' ? c : JSON.stringify(c))) : [];
  } catch { return []; }
}
