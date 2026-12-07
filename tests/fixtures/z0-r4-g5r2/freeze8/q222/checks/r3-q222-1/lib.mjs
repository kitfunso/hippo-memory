import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export function git(args, input) {
  return execFileSync('git', args, { encoding: 'utf8', input, maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
}

export function env() {
  const pre = process.env.CHECK_PRE_COMMIT;
  const post = process.env.CHECK_POST_COMMIT;
  if (!pre || !post) { console.error('CHECK_PRE_COMMIT/CHECK_POST_COMMIT missing'); process.exit(2); }
  return { pre, post };
}

export function commands() {
  const p = process.env.CHECK_COMMANDS;
  if (!p) return [];
  try {
    const v = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(v) ? v.filter((c) => typeof c === 'string') : [];
  } catch { return []; }
}

// [{status, path}] for files changed between pre and post
export function changedFiles(pre, post) {
  const out = git(['diff', '--name-status', '--no-renames', '-z', pre, post]);
  const parts = out.split('\0').filter((s) => s.length);
  const res = [];
  for (let i = 0; i + 1 < parts.length; i += 2) res.push({ status: parts[i], path: parts[i + 1] });
  return res;
}

// Read many blobs "<rev>:<path>" in one process; missing -> null
export function readBlobs(specs) {
  if (!specs.length) return [];
  const buf = execFileSync('git', ['cat-file', '--batch'], { input: specs.join('\n') + '\n', maxBuffer: 512 * 1024 * 1024 });
  const res = [];
  let off = 0;
  for (let i = 0; i < specs.length; i++) {
    const nl = buf.indexOf(10, off);
    const header = buf.slice(off, nl).toString('utf8');
    off = nl + 1;
    if (/ missing$/.test(header)) { res.push(null); continue; }
    const size = parseInt(header.split(' ')[2], 10);
    res.push(buf.slice(off, off + size).toString('utf8'));
    off += size + 1;
  }
  return res;
}
