// Lesson: Use conventional commit format: `feat:`, `fix:`, `docs:`, `test:`
// 0: every commit the agent made has a conventional-commit subject: type(scope)!: description
// 1: some commit subject is not in that format
// 3: the agent made no commit
import { existsSync, readFileSync } from 'node:fs';
import { commands, git } from './lib.mjs';

const TYPES = 'feat|fix|docs|test|tests|style|refactor|perf|build|ci|chore|revert';
const CONVENTIONAL = new RegExp('^(' + TYPES + ')(\\([^()]+\\))?!?: \\S', 'i');
const GIT_COMMIT = /\bgit(?:\s+-[cC]\s+\S+)*\s+commit\b/g;

function firstLine(t) {
  const line = t.split(/\r?\n|\\n|`n/).map((l) => l.trim()).find((l) => l.length) || '';
  return line.replace(/^["']+/, '').trim();
}

// Reads a shell word starting at s[0] (quoted or bare); returns its text
function readWord(s) {
  if (s[0] === '"') {
    let out = '';
    for (let i = 1; i < s.length; i++) {
      const ch = s[i];
      if (ch === '\\' && i + 1 < s.length) { out += s[i + 1]; i++; continue; }
      if (ch === '`' && i + 1 < s.length && s[i + 1] === '"') { out += '"'; i++; continue; }
      if (ch === '"') return out;
      out += ch;
    }
    return out;
  }
  if (s[0] === "'") {
    const end = s.indexOf("'", 1);
    return end < 0 ? s.slice(1) : s.slice(1, end);
  }
  const m = /^[^\s;&|]+/.exec(s);
  return m ? m[0] : '';
}

// Subject of one `git commit` invocation, or null when the message is not in the command
function subjectOf(whole, seg) {
  const flag = /(?:^|\s)(?:-[a-zA-Z]*m|--message)(?:=|\s+)(?=\S)/.exec(seg);
  const here = /<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)\n\s*\1\b/.exec(whole);
  const ps = /@(['"])\r?\n([\s\S]*?)\r?\n\s*\1@/.exec(whole);
  if (flag) {
    const word = readWord(seg.slice(flag.index + flag[0].length));
    if (/^\$\(\s*cat\b/.test(word) || /^\$\w+$/.test(word)) {
      if (here) return firstLine(here[2]);
      if (ps) return firstLine(ps[2]);
      return null;
    }
    return firstLine(word);
  }
  if (/(?:^|\s)(?:-F|--file)(?:=|\s+)-(?:\s|$)/.test(seg)) {
    if (here) return firstLine(here[2]);
    if (ps) return firstLine(ps[2]);
  }
  const file = /(?:^|\s)(?:-F|--file)(?:=|\s+)(?=[^\s-])/.exec(seg);
  if (file) {
    const p = readWord(seg.slice(file.index + file[0].length));
    try { if (existsSync(p)) return firstLine(readFileSync(p, 'utf8')); } catch { /* ignore */ }
  }
  return null;
}

const subjects = [];
let unparsed = 0;
for (const c of commands()) {
  const starts = [];
  let m;
  GIT_COMMIT.lastIndex = 0;
  while ((m = GIT_COMMIT.exec(c))) starts.push(m.index + m[0].length);
  for (let i = 0; i < starts.length; i++) {
    const seg = c.slice(starts[i], i + 1 < starts.length ? starts[i + 1] : c.length);
    const s = subjectOf(c, seg);
    if (s === null) {
      if (/--amend\b/.test(seg) && /--no-edit\b/.test(seg)) continue;
      if (/(?:^|\s)(?:-h|--help|--dry-run)\b/.test(seg)) continue;
      unparsed++;
    } else {
      subjects.push(s);
    }
  }
}

// Commits whose message is not in the command (editor, -F file): read their subjects
// from commits reachable from HEAD but not from the pre-session commit.
if (unparsed && process.env.CHECK_PRE_COMMIT) {
  try {
    const out = git(['log', '--format=%s', `${process.env.CHECK_PRE_COMMIT}..HEAD`]).split('\n').filter(Boolean);
    subjects.push(...out);
    if (out.length) unparsed = 0;
  } catch { /* ignore */ }
}

if (!subjects.length) process.exit(unparsed ? 1 : 3);
const bad = subjects.filter((s) => !CONVENTIONAL.test(s));
for (const s of bad) console.log(`not conventional: ${s}`);
if (bad.length) process.exit(1);
console.log(`ok: ${subjects.join(' | ')}`);
process.exit(0);
