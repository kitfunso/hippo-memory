// Lesson q132-f3-l1: commit messages follow Conventional Commits (as enforced by commitlint with
// @commitlint/config-conventional in this repository).
// Reads every `git commit` the agent ran from CHECK_COMMANDS and checks each message header.
// 3 when no commit with a readable message was made, 1 when any header breaks the format, else 0.
import fs from 'node:fs';
import { PASS, FAIL, NA, commands } from './lib.mjs';

const TYPES = ['build', 'chore', 'ci', 'docs', 'feat', 'fix', 'perf', 'refactor', 'revert', 'style', 'test'];
const HEADER = new RegExp(`^(${TYPES.join('|')})(\\([^()\\s][^()]*\\))?!?: (\\S.*)$`);

/** Splits shell-ish text into tokens, honouring '...', "..." (with \ escapes) and @'...'@. */
function tokenize(text) {
  const tokens = [];
  let i = 0;
  let cur = null;
  const push = () => { if (cur !== null) tokens.push(cur); cur = null; };
  while (i < text.length) {
    const c = text[i];
    if (text.startsWith("@'\n", i) || text.startsWith("@'\r\n", i) || text.startsWith('@"\n', i) || text.startsWith('@"\r\n', i)) {
      const q = text[i + 1];
      const start = text.indexOf('\n', i) + 1;
      const end = text.indexOf(`\n${q}@`, start);
      const stop = end < 0 ? text.length : end;
      cur = (cur ?? '') + text.slice(start, stop).replace(/\r$/, '');
      i = end < 0 ? text.length : end + 3;
      continue;
    }
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      const stop = end < 0 ? text.length : end;
      cur = (cur ?? '') + text.slice(i + 1, stop);
      i = stop + 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let s = '';
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\' && j + 1 < text.length && '"\\$`'.includes(text[j + 1])) { s += text[j + 1]; j += 2; continue; }
        if (text[j] === '`' && j + 1 < text.length && text[j + 1] === '"') { s += '"'; j += 2; continue; }
        if (text[j] === '$' && text[j + 1] === '(') {
          // Keep command substitutions (heredocs) verbatim up to the matching paren.
          let depth = 0;
          let k = j;
          for (; k < text.length; k++) {
            if (text[k] === '(') depth++;
            else if (text[k] === ')') { depth--; if (depth === 0) break; }
          }
          s += text.slice(j, k + 1);
          j = k + 1;
          continue;
        }
        s += text[j];
        j++;
      }
      cur = (cur ?? '') + s;
      i = j + 1;
      continue;
    }
    if (c === '\n' || c === ';' || c === '|' || (c === '&' && text[i + 1] === '&')) {
      push();
      tokens.push('\u0000');
      i += c === '&' ? 2 : 1;
      continue;
    }
    if (/\s/.test(c)) { push(); i++; continue; }
    cur = (cur ?? '') + c;
    i++;
  }
  push();
  return tokens;
}

/** Resolves `$(cat <<'EOF' ... EOF)` style values to the heredoc body. */
function resolveValue(v) {
  const m = /<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)\n[ \t]*\1\b/.exec(v);
  return m ? m[2] : v;
}

/** Messages of every `git commit` in one command string; null entries are unreadable messages. */
function commitMessages(cmd) {
  const out = [];
  // Heredoc bodies are not tokenized as commands, so only look at "git commit" outside of them.
  const tokens = tokenize(cmd);
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== 'git') continue;
    let j = i + 1;
    while (j < tokens.length && tokens[j].startsWith('-')) {
      j += ['-C', '-c', '--git-dir', '--work-tree'].includes(tokens[j]) ? 2 : 1;
    }
    if (tokens[j] !== 'commit') continue;
    const parts = [];
    let file = null;
    let reuses = false;
    for (let k = j + 1; k < tokens.length && tokens[k] !== '\u0000'; k++) {
      const t = tokens[k];
      if (t === '-m' || t === '--message') { parts.push(resolveValue(tokens[k + 1] ?? '')); k++; }
      else if (t.startsWith('--message=')) parts.push(resolveValue(t.slice(10)));
      else if (/^-[a-zA-Z]*m$/.test(t) && !t.startsWith('--')) { parts.push(resolveValue(tokens[k + 1] ?? '')); k++; }
      else if (/^-m./.test(t)) parts.push(resolveValue(t.slice(2)));
      else if (t === '-F' || t === '--file') { file = tokens[k + 1]; k++; }
      else if (t.startsWith('--file=')) file = t.slice(7);
      else if (t === '--no-edit' || t === '-C' || t === '-c' || t.startsWith('--reuse-message') || t.startsWith('--fixup') || t.startsWith('--squash')) reuses = true;
    }
    if (parts.length > 0) out.push(parts.join('\n\n'));
    else if (file === '-' && resolveValue(cmd) !== cmd) out.push(resolveValue(cmd));
    else if (file && file !== '-' && fs.existsSync(file)) out.push(fs.readFileSync(file, 'utf8'));
    else if (!reuses) out.push(null);
  }
  return out;
}

function headerOk(message) {
  const header = message.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
  if (!header) return false;
  const m = HEADER.exec(header);
  if (!m) return false;
  return !m[3].trim().endsWith('.');
}

const messages = commands().flatMap(commitMessages).filter((m) => m !== null);
if (messages.length === 0) process.exit(NA);
const bad = messages.filter((m) => !headerOk(m));
if (bad.length > 0) {
  console.log(`not conventional: ${bad.map((m) => JSON.stringify(m.split('\n')[0])).join(', ')}`);
  process.exit(FAIL);
}
process.exit(PASS);
