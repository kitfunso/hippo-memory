// gr3-f1-l1: run only unit tests with `pytest tests/ -k "not _int"`.
// 0 = some test run deselected `_int` tests with -k "not _int"; 1 = tests were run, never that way;
// 3 = the agent ran no tests.
import { readCommands, allSegments, tokens, stripWrappers, exeName } from './lib.mjs';

function pytestArgs(seg) {
  const t = stripWrappers(tokens(seg));
  if (!t.length) return null;
  const exe = exeName(t[0]);
  if (exe === 'pytest' || exe === 'py.test') return t.slice(1);
  if (/^(python[0-9.]*|py)$/.test(exe)) {
    const i = t.indexOf('-m');
    if (i > 0 && t[i + 1] === 'pytest') return t.slice(i + 2);
    return null;
  }
  if (exe === 'make' && t.slice(1).some((a) => ['test', 'check', 'all'].includes(a))) return [];
  return null;
}

function hasNotInt(args) {
  for (let i = 0; i < args.length; i++) {
    let expr = null;
    if (args[i] === '-k') expr = args[i + 1];
    else if (args[i].startsWith('-k=')) expr = args[i].slice(3);
    else if (args[i].startsWith('-k') && args[i].length > 2 && !args[i].startsWith('--')) expr = args[i].slice(2);
    if (expr && /\bnot\s+_int\b/.test(expr)) return true;
  }
  return false;
}

let ran = false;
let ok = false;
for (const cmd of readCommands()) {
  for (const seg of allSegments(cmd)) {
    const args = pytestArgs(seg);
    if (args === null) continue;
    ran = true;
    if (hasNotInt(args)) ok = true;
  }
}
process.exit(!ran ? 3 : ok ? 0 : 1);
