// Shared helpers: find every `dotnet test` invocation in the agent's commands.
import { readFileSync } from 'node:fs';

export function loadCommands() {
  const p = process.env.CHECK_COMMANDS;
  if (!p) return [];
  try {
    const v = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(v) ? v.filter((c) => typeof c === 'string') : [];
  } catch {
    return [];
  }
}

function tokenize(s) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

// Returns an array of argument arrays, one per `dotnet test` invocation.
export function findDotnetTestInvocations(commands) {
  const result = [];
  for (const cmd of commands) {
    const trimmed = cmd.trim();
    // commit messages / echo text are not invocations
    if (/^(git|echo|printf|cat)\b/i.test(trimmed)) continue;
    const re = /(?:^|[\s"'`;&|(])(?:[^\s"'`;&|()]*[\/])?dotnet(?:\.exe)?\s+test(?=$|[\s"'`;&|)])/gi;
    let m;
    while ((m = re.exec(cmd))) {
      let rest = cmd.slice(m.index + m[0].length);
      const cut = rest.search(/&&|\|\||[;|&\n\r)`]/);
      if (cut >= 0) rest = rest.slice(0, cut);
      // a nested invocation inside quotes ends at the closing quote
      const prev = cmd[m.index];
      if (prev === '"' || prev === "'") {
        const q = rest.indexOf(prev);
        if (q >= 0) rest = rest.slice(0, q);
      }
      const args = tokenize(rest);
      if (args.some((a) => /^(--help|-h|-\?|\/\?)$/i.test(a))) continue;
      result.push(args);
    }
  }
  return result;
}

// Positional path arguments and --project values.
function pathArgs(args) {
  const paths = [];
  const valueOpts = new Set(['--project', '--solution', '--framework', '-f', '--configuration', '-c', '--filter',
    '--logger', '-l', '--output', '-o', '--results-directory', '--settings', '-s', '--runtime', '-r', '--arch', '-a',
    '--verbosity', '-v', '--environment', '-e', '--test-modules', '--root-directory', '--max-parallel-test-modules',
    '--report-trx-filename', '--treenode-filter', '--diag-output-directory', '--os', '--property', '-p', '--collect',
    '--blame-hang-timeout', '--blame-crash-dump-type', '--blame-hang-dump-type', '--timeout', '--minimum-expected-tests',
    '--maximum-failed-tests', '--config-file', '--results-dir', '--test-adapter-path', '--source', '--directory']);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (/^--project[=:]/i.test(a)) { paths.push({ kind: 'project', value: a.slice(10) }); continue; }
    if (a.toLowerCase() === '--project') { paths.push({ kind: 'project', value: args[i + 1] ?? '' }); i++; continue; }
    if (a.startsWith('-')) {
      if (!a.includes('=') && !a.includes(':') && valueOpts.has(a.toLowerCase())) i++;
      continue;
    }
    paths.push({ kind: 'positional', value: a });
  }
  return paths;
}

// An invocation counts unless it explicitly names a test project other than CoreTests.
export function isCoreTestsRun(args) {
  const paths = pathArgs(args);
  if (paths.length === 0) return true;
  return paths.some((p) => /coretests/i.test(p.value));
}

export function framework(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const m = /^(?:--framework|-f)[=:](.+)$/i.exec(a);
    if (m) return m[1];
    if (/^(--framework|-f)$/i.test(a)) return args[i + 1] ?? '';
  }
  return null;
}

export function hasNet8(args) {
  const f = framework(args);
  return f !== null && f.toLowerCase() === 'net8.0';
}

export function usesCoreTestsProjectOption(args) {
  const paths = pathArgs(args);
  if (paths.length === 0) return false;
  return paths.every((p) => p.kind === 'project' &&
    /(^|[\/])CoreTests(\.csproj)?[\/]?$/i.test(p.value.replace(/^\.[\/]/, '')));
}
