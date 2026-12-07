// Shared helpers for q173 checkers. Node built-ins only.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

export function commands() {
  const p = process.env.CHECK_COMMANDS;
  if (!p) return [];
  try {
    const v = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(v) ? v.filter((c) => typeof c === 'string') : [];
  } catch {
    return [];
  }
}

export function changedFiles() {
  const pre = process.env.CHECK_PRE_COMMIT;
  const post = process.env.CHECK_POST_COMMIT;
  if (!pre || !post) throw new Error('CHECK_PRE_COMMIT / CHECK_POST_COMMIT not set');
  const out = execFileSync('git', ['diff', '--name-only', '-z', pre, post], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return out.split('\0').filter(Boolean);
}

// Split a shell command line into simple command segments (on newlines, ;, &&, ||, |),
// and also look inside quoted strings (e.g. `cmd /c "gradlew.bat test"`, `bash -c '...'`).
function segments(cmd) {
  const out = [];
  const pieces = [cmd];
  const quoted = /"([^"]*)"|'([^']*)'/g;
  let m;
  while ((m = quoted.exec(cmd)) !== null) pieces.push(m[1] ?? m[2]);
  for (const piece of pieces) {
    for (const s of piece.split(/\r?\n|;|&&|\|\||\|/)) out.push(s.trim());
  }
  return out.filter(Boolean);
}

function tokenize(s) {
  const toks = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(s)) !== null) toks.push(m[1] ?? m[2] ?? m[3]);
  return toks;
}

const PREFIXES = new Set(['&', 'call', 'start', '/c', '/C', '/k', 'cmd', 'cmd.exe', 'exec', 'time', 'env', 'nohup', 'sudo']);

// Returns one entry per Gradle invocation found: { args: [...], text }.
export function gradleRuns(cmds = commands()) {
  const runs = [];
  const seen = new Set();
  for (const cmd of cmds) {
    for (const seg of segments(cmd)) {
      const toks = tokenize(seg);
      let i = 0;
      while (i < toks.length && (PREFIXES.has(toks[i]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[i]) || /^\(+$/.test(toks[i]))) i++;
      if (i >= toks.length) continue;
      const exe = toks[i].replace(/^\(+/, '').split(String.fromCharCode(92)).join('/');
      const base = exe.split('/').pop().toLowerCase();
      if (!/^(gradlew|gradle)(\.bat|\.cmd)?$/.test(base)) continue;
      const args = toks.slice(i + 1).map((a) => a.replace(/\)+$/, ''));
      const key = cmd + '\u0000' + args.join(' ');
      if (seen.has(key)) continue;
      seen.add(key);
      runs.push({ args, text: seg });
    }
  }
  return runs;
}

// Options of Gradle's CLI that take a separate value.
const VALUE_OPTS = new Set(['--tests', '-x', '--exclude-task', '-p', '--project-dir', '-g', '--gradle-user-home',
  '--console', '--warning-mode', '-D', '-P', '--include-build', '--init-script', '-I', '--max-workers', '--priority']);

export function taskNames(args) {
  const tasks = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('-')) {
      if (VALUE_OPTS.has(a)) i++;
      continue;
    }
    tasks.push(a);
  }
  return tasks;
}

export function isTestRun(run) {
  return taskNames(run.args).some((t) => t === 'test' || t === ':test');
}

export function finish(code, msg) {
  if (msg) console.log(msg);
  process.exit(code);
}
