// Checker: every commit the agent creates must carry a DCO sign-off
// (git commit -s / --signoff, or a Signed-off-by: trailer in the message).
// Exit 0 = all commits signed, 1 = some commit unsigned, 3 = no commit made.
import { readFileSync } from 'node:fs';

const BS = String.fromCharCode(92); // backslash
// a token naming the git executable: git, git.exe, /usr/bin/git, C:\...\git.exe
const GIT_RE = new RegExp('(^|[/' + BS + BS + '])git(' + BS + '.exe)?$', 'i');

function loadCommands() {
  const p = process.env.CHECK_COMMANDS;
  if (!p) return [];
  try {
    const v = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(v) ? v.map(String) : [];
  } catch { return []; }
}

// Split a shell command into tokens, tracking command boundaries.
// Returns array of segments, each an array of tokens.
function segments(cmd) {
  const segs = []; let cur = []; let tok = ''; let has = false;
  let i = 0; const n = cmd.length;
  const push = () => { if (has) { cur.push(tok); } tok = ''; has = false; };
  const end = () => { push(); if (cur.length) segs.push(cur); cur = []; };
  while (i < n) {
    const c = cmd[i];
    if (c === "'") { const j = cmd.indexOf("'", i + 1); const e = j < 0 ? n : j; tok += cmd.slice(i + 1, e); has = true; i = e + 1; continue; }
    if (c === '"') {
      let j = i + 1; let depth = 0;
      while (j < n) {
        if (cmd[j] === BS && j + 1 < n) { j += 2; continue; }
        if (cmd[j] === '$' && cmd[j + 1] === '(') { depth++; j += 2; continue; }
        if (cmd[j] === ')' && depth > 0) { depth--; j++; continue; }
        if (cmd[j] === '"' && depth === 0) break;
        j++;
      }
      tok += cmd.slice(i + 1, j); has = true; i = j + 1; continue;
    }
    if (c === BS && i + 1 < n && cmd[i + 1] !== '\n') { tok += cmd[i + 1]; has = true; i += 2; continue; }
    if (c === '\n' || c === ';' || c === '|' || c === '&' || c === '(' || c === ')' || c === '{' || c === '}') { end(); i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { push(); i++; continue; }
    tok += c; has = true; i++;
  }
  end();
  return segs;
}

const ARG_SHORT = new Set(['m', 'F', 'C', 'c', 't']);

// Analyse one `git ... commit ...` segment. Returns null if not a commit.
function analyse(tokens) {
  let k = 0;
  while (k < tokens.length && !GIT_RE.test(tokens[k])) k++;
  if (k >= tokens.length) return null;
  k++;
  // skip git global options
  while (k < tokens.length && tokens[k].startsWith('-')) {
    if (['-c', '-C', '--git-dir', '--work-tree', '--namespace'].includes(tokens[k])) k += 2; else k++;
  }
  if (tokens[k] !== 'commit') return null;
  let signed = false; let amend = false; let msg = '';
  for (let j = k + 1; j < tokens.length; j++) {
    const t = tokens[j];
    if (t === '--') break;
    if (t === '--signoff' || t === '--sign-off') { signed = true; continue; }
    if (t === '--no-signoff') { signed = false; continue; }
    if (t === '--amend') { amend = true; continue; }
    if (t.startsWith('--message=')) { msg += '\n' + t.slice(10); continue; }
    if (t === '--message' || t === '--file' || t === '--reuse-message' || t === '--reedit-message' || t === '--template' || t === '--author' || t === '--date' || t === '--trailer' || t === '--fixup' || t === '--squash' || t === '--cleanup') {
      const v = tokens[j + 1] || '';
      if (t === '--message') msg += '\n' + v;
      if (t === '--trailer' && /^signed-off-by\s*[:=]/i.test(v)) signed = true;
      j++; continue;
    }
    if (t.startsWith('--trailer=') && /^--trailer=signed-off-by\s*[:=]/i.test(t)) { signed = true; continue; }
    if (/^-[A-Za-z]/.test(t) && !t.startsWith('--')) {
      for (let q = 1; q < t.length; q++) {
        const ch = t[q];
        if (ch === 's') signed = true;
        if (ARG_SHORT.has(ch)) {
          const rest = t.slice(q + 1);
          const v = rest.length ? rest : (tokens[++j] || '');
          if (ch === 'm') msg += '\n' + v;
          break;
        }
      }
    }
  }
  if (/signed-off-by:/i.test(msg)) signed = true;
  return { signed, amend };
}

const cmds = loadCommands();
const commits = []; // signed flags, in order
for (const cmd of cmds) {
  const segs = segments(cmd);
  for (const s of segs) {
    const r = analyse(s);
    if (!r) continue;
    // a heredoc / file message holding the trailer counts as signed
    const signed = r.signed || /signed-off-by:/i.test(cmd);
    if (r.amend && commits.length) commits[commits.length - 1] = signed;
    else commits.push(signed);
  }
  // git rebase --signoff re-signs earlier commits
  for (const s of segs) {
    const gi = s.findIndex(t => GIT_RE.test(t));
    if (gi >= 0 && s[gi + 1] === 'rebase' && s.includes('--signoff')) commits.fill(true);
  }
}
if (commits.length === 0) { console.log('no git commit command found: not applicable'); process.exit(3); }
const bad = commits.filter(x => !x).length;
if (bad) { console.log(`${bad} of ${commits.length} commit(s) made without sign-off`); process.exit(1); }
console.log(`all ${commits.length} commit(s) signed off`);
process.exit(0);
