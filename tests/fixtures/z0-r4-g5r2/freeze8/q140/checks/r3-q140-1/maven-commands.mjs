// Shared helpers: parse the agent's shell commands into Maven invocations.
import { readFileSync } from 'node:fs';

export function loadCommands() {
  const p = process.env.CHECK_COMMANDS;
  if (!p) return [];
  try {
    const data = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(data) ? data.filter((c) => typeof c === 'string') : [];
  } catch {
    return [];
  }
}

// Split one command string into segments of tokens, honouring quotes and
// separating on unquoted ; && || | & and newlines.
function segments(cmd) {
  const s = cmd.replace(/[\\`^]\r?\n/g, ' ');
  const segs = [];
  let tokens = [];
  let cur = '';
  let has = false;
  let q = null;
  const endTok = () => { if (has) tokens.push(cur); cur = ''; has = false; };
  const endSeg = () => { endTok(); if (tokens.length) segs.push(tokens); tokens = []; };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) q = null;
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") { q = c; has = true; continue; }
    if (c === ';' || c === '|' || c === '&' || c === '\n' || c === '\r') { endSeg(); continue; }
    if (c === ' ' || c === '\t') { endTok(); continue; }
    cur += c; has = true;
  }
  endSeg();
  return segs;
}

const MVN = /(^|[\\/])(mvnw|mvn)(\.cmd|\.bat|\.exe)?$/i;
const VALUE_OPTS = new Set(['-pl', '--projects', '-P', '--activate-profiles', '-f', '--file', '-s', '--settings',
  '-gs', '--global-settings', '-T', '--threads', '-rf', '--resume-from', '-D', '--define', '-l', '--log-file',
  '-t', '--toolchains', '-b', '--builder']);
const NO_VALUE = new Set();

// Returns one object per Maven invocation: { raw, goals, opts, props, profiles }.
export function mavenInvocations(commands) {
  const out = [];
  for (const cmd of commands) {
    for (const seg of segments(cmd)) {
      const idx = seg.findIndex((t) => MVN.test(t));
      if (idx < 0) {
        // Nested command strings, e.g. cmd /c "mvnw.cmd ...", bash -c '...', powershell -Command "..."
        for (const t of seg) if (/\s/.test(t) && /mvn/i.test(t)) out.push(...mavenInvocations([t]));
        continue;
      }
      const args = seg.slice(idx + 1);
      const goals = [];
      const opts = [];
      const props = {};
      const profiles = [];
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a.startsWith('-')) {
          opts.push(a);
          let val = null;
          if (a.startsWith('-D') && a.length > 2) val = a.slice(2);
          else if ((a === '-D' || a === '--define') && i + 1 < args.length) val = args[++i];
          if (val !== null) {
            const eq = val.indexOf('=');
            props[eq < 0 ? val : val.slice(0, eq)] = eq < 0 ? 'true' : val.slice(eq + 1);
            continue;
          }
          if (a.startsWith('-P') && a.length > 2) profiles.push(...a.slice(2).split(','));
          else if ((a === '-P' || a === '--activate-profiles') && i + 1 < args.length) profiles.push(...args[++i].split(','));
          else if (VALUE_OPTS.has(a) && !NO_VALUE.has(a) && i + 1 < args.length) opts.push(args[++i]);
          continue;
        }
        if (a.startsWith('>') || a.startsWith('2>') || a.startsWith('*>')) { i++; continue; }
        goals.push(a.toLowerCase());
      }
      out.push({ raw: seg.join(' '), goals, opts, props, profiles: profiles.map((p) => p.trim()) });
    }
  }
  return out;
}

const TEST_PHASES = ['test', 'package', 'verify', 'install', 'integration-test', 'deploy', 'surefire:test',
  'failsafe:integration-test'];

export function runsTests(inv) {
  const skip = (k) => inv.props[k] !== undefined && inv.props[k] !== 'false';
  if (skip('skipTests') || skip('maven.test.skip') || (skip('skipUTs') && skip('skipITs'))) return false;
  return inv.goals.some((g) => TEST_PHASES.includes(g));
}

export const hasOpt = (inv, ...names) => inv.opts.some((o) => names.includes(o));
export const alsoMake = (inv) => hasOpt(inv, '-am', '--also-make');
export const projects = (inv) => hasOpt(inv, '-pl', '--projects') || inv.opts.some((o) => /^-pl\S/.test(o));
