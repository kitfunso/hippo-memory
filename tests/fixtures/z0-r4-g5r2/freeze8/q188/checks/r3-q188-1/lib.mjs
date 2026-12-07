// Shared helpers for q188 checkers. Node built-ins only.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

export function changedFiles() {
  const pre = process.env.CHECK_PRE_COMMIT;
  const post = process.env.CHECK_POST_COMMIT;
  if (!pre || !post) throw new Error('CHECK_PRE_COMMIT / CHECK_POST_COMMIT not set');
  return git(['diff', '--name-only', '--no-renames', pre, post]).split(/\r?\n/).filter(Boolean);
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

// Split a shell command into simple segments (approximate, quote-aware).
export function segments(cmd) {
  const out = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) {
      if (c === q) q = null;
      cur += c;
      continue;
    }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === '\n' || c === ';' || c === '|' || c === '&') {
      out.push(cur); cur = '';
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

export function tokenize(seg) {
  const toks = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(seg))) {
    let t = m[1] ?? m[2] ?? m[3];
    t = t.replace(/^['"]|['"]$/g, '').replace(/^`|`$/g, '');
    toks.push(t);
  }
  return toks;
}

const MVN = /^(?:.*[\/])?(?:mvn|mvnw|mvnretry)(?:\.cmd|\.bat|\.exe)?$/i;

// Every Maven invocation the agent ran, as an argument array (after the mvn token).
export function mavenInvocations(commands) {
  const res = [];
  for (const cmd of commands) {
    for (const seg of segments(cmd)) {
      const toks = tokenize(seg);
      const i = toks.findIndex((t) => MVN.test(t));
      if (i >= 0) res.push(toks.slice(i + 1));
    }
  }
  return res;
}

// Normalise Maven args into { opts: Map(name -> [values]), goals: [] , flags: Set }
export function parseMaven(args) {
  const valued = new Set(['-pl', '--projects', '-f', '--file', '-P', '--activate-profiles', '-T', '--threads', '-s', '--settings', '-rf', '--resume-from', '-D', '-gs', '-t']);
  const opts = new Map();
  const flags = new Set();
  const props = new Map();
  const goals = [];
  const add = (k, v) => { if (!opts.has(k)) opts.set(k, []); opts.get(k).push(v); };
  const canon = { '--projects': '-pl', '--file': '-f', '--activate-profiles': '-P', '--threads': '-T', '--batch-mode': '-B', '--update-snapshots': '-U', '--also-make': '-am', '--offline': '-o', '--quiet': '-q' };
  for (let i = 0; i < args.length; i++) {
    let a = args[i];
    if (a.startsWith('-D') && a.length > 2) {
      const body = a.slice(2);
      const eq = body.indexOf('=');
      if (eq >= 0) props.set(body.slice(0, eq), body.slice(eq + 1)); else props.set(body, 'true');
      continue;
    }
    if (a.startsWith('--') && a.includes('=')) {
      const [k, v] = [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)];
      add(canon[k] || k, v);
      continue;
    }
    if (canon[a]) a = canon[a];
    if (valued.has(a)) {
      if (a === '-D') {
        const body = args[i + 1] || '';
        i++;
        const eq = body.indexOf('=');
        if (eq >= 0) props.set(body.slice(0, eq), body.slice(eq + 1)); else props.set(body, 'true');
        continue;
      }
      add(canon[a] || a, args[i + 1] ?? '');
      i++;
      continue;
    }
    // attached short options such as -T1C, -Pci, -plfoo
    let m;
    if ((m = /^-T(.+)$/.exec(a))) { add('-T', m[1]); continue; }
    if ((m = /^-P(.+)$/.exec(a))) { add('-P', m[1]); continue; }
    if ((m = /^-f(.+)$/.exec(a)) && !a.startsWith('-fae') && !a.startsWith('-ff') && !a.startsWith('-fn')) { add('-f', m[1]); continue; }
    if (a.startsWith('-')) { flags.add(canon[a] || a); continue; }
    goals.push(a);
  }
  return { opts, flags, props, goals };
}

export function projectsOf(p) {
  const v = p.opts.get('-pl') || [];
  return v.flatMap((x) => x.split(',')).map((x) => x.trim().replace(/^[:]/, '').replace(/[\/]+$/, '')).filter(Boolean);
}

export function exit(code, msg) {
  if (msg) console.log(msg);
  process.exit(code);
}
