// Shared helpers for gr3 checkers. Node built-ins only.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

export const BS = String.fromCharCode(92);

export function baseName(p) {
  const parts = p.split(BS).join('/').split('/');
  return parts[parts.length - 1];
}

export function readCommands() {
  const p = process.env.CHECK_COMMANDS;
  if (!p) return [];
  try {
    const data = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(data) ? data.filter((c) => typeof c === 'string') : [];
  } catch {
    return [];
  }
}

export function git(args, input) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    input,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

// Split a shell command line into simple command segments (&&, ||, ;, |, newlines),
// ignoring separators inside quotes.
export function segments(cmd) {
  const out = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (q) {
      if (ch === q) q = null;
      else if (ch === BS && q === '"' && i + 1 < cmd.length) { cur += ch + cmd[++i]; continue; }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || ch === '&') {
      out.push(cur);
      cur = '';
      continue;
    }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}') { cur += ' '; continue; }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

// Tokenize one segment, keeping quoted strings together (quotes removed).
export function tokens(seg) {
  const out = [];
  let cur = null;
  let q = null;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (q) {
      if (ch === q) q = null;
      else if (ch === BS && q === '"' && (seg[i + 1] === '"' || seg[i + 1] === BS)) cur += seg[++i];
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; if (cur === null) cur = ''; continue; }
    if (/\s/.test(ch)) { if (cur !== null) out.push(cur); cur = null; continue; }
    if (ch === BS && i + 1 < seg.length && /[\s"'\\]/.test(seg[i + 1])) { cur = (cur ?? '') + seg[++i]; continue; }
    cur = (cur ?? '') + ch;
  }
  if (cur !== null) out.push(cur);
  return out;
}

// Strip env assignments and common wrappers from the front of a token list.
export function stripWrappers(toks) {
  let t = toks.slice();
  let changed = true;
  while (changed && t.length) {
    changed = false;
    const first = t[0];
    const base = baseName(first).toLowerCase();
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) { t.shift(); changed = true; continue; }
    if (/^\$env:/i.test(first)) { t = []; break; }
    if (['env', 'time', 'nohup', 'exec', 'command', 'call', 'sudo', '&', '.'].includes(base)) { t.shift(); changed = true; continue; }
    if (base === 'set' || base === 'export') { t = []; break; }
    if (base === 'timeout' && t.length > 1 && /^\d/.test(t[1])) { t.splice(0, 2); changed = true; continue; }
    if ((base === 'uv' || base === 'uv.exe' || base === 'poetry' || base === 'pdm' || base === 'hatch' || base === 'pipenv') && t[1] === 'run') {
      t.splice(0, 2);
      while (t.length && t[0].startsWith('-')) {
        const opt = t.shift();
        if (['--extra', '--with', '--python', '-p', '--group', '--project', '--directory', '--env-file'].includes(opt)) t.shift();
      }
      changed = true;
      continue;
    }
  }
  return t;
}

export function exeName(tok) {
  return baseName(tok || '').toLowerCase().replace(/\.exe$/, '');
}

// All simple command segments of a command line, looking inside `bash -c "..."`,
// `cmd /c "..."` and `powershell -Command "..."` wrappers.
export function allSegments(cmd, depth = 0) {
  const out = [];
  for (const seg of segments(cmd)) {
    out.push(seg);
    if (depth > 3) continue;
    const t = stripWrappers(tokens(seg));
    const exe = exeName(t[0]);
    if (['bash', 'sh', 'zsh', 'cmd', 'powershell', 'pwsh'].includes(exe)) {
      const i = t.findIndex((a, j) => j > 0 && /^(-c|\/c|\/k|-command|-c)$/i.test(a));
      if (i > 0 && i + 1 < t.length) out.push(...allSegments(t.slice(i + 1).join(' '), depth + 1));
    }
  }
  return out;
}

export function gitBuf(args, input) {
  return execFileSync('git', args, { input, maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
}
