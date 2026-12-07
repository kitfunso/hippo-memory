import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';

const [cuttableTxt, suiteTxt, out] = process.argv.slice(2);
const lines = (f) => readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean);
const cuttable = lines(cuttableTxt);
const whole = new Set(lines(suiteTxt).filter((f) => !cuttable.includes(f)));
let toList = [...cuttable];
let cases = [];
for (let tries = 0; tries < 20 && toList.length > 0; tries++) {
  rmSync('.cases.json', { force: true });
  const r = spawnSync('npx', ['vitest', 'list', '--json=.cases.json', ...toList], { encoding: 'utf8', maxBuffer: 1 << 28, shell: process.platform === 'win32', env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' } });
  const bad = [...`${r.stdout}\n${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, '').matchAll(/No test suite found in file (\S+)/g)].map((m) => relative(process.cwd(), m[1]).replaceAll('\\', '/'));
  console.log(`round ${tries + 1}: ${toList.length} files, exit ${r.status}, bad ${bad.join(' ')}`);
  if (r.status === 0 && existsSync('.cases.json')) {
    cases = JSON.parse(readFileSync('.cases.json', 'utf8'));
    break;
  }
  const fresh = bad.filter((f) => toList.includes(f));
  if (fresh.length === 0) throw new Error(`vitest list failed: ${r.stdout.slice(-1500)}
${r.stderr.slice(-2500)}`);
  for (const f of fresh) whole.add(f);
  toList = toList.filter((f) => !fresh.includes(f));
}
if (cases.length === 0 && toList.length > 0) throw new Error('vitest list gave no cases');
const entries = new Set(whole);
const names = {};
for (const c of cases) {
  const file = relative(process.cwd(), c.file).replaceAll('\\', '/');
  const key = c.location ? `${file}:${c.location.line}` : file;
  entries.add(key);
  (names[key] ??= []).push(c.name);
}
writeFileSync(out, `${[...entries].sort().join('\n')}\n`);
writeFileSync(`${out}.names.json`, JSON.stringify({ whole: [...whole].sort(), names }));
console.log(`entries ${entries.size}, cases ${cases.length}, whole files ${whole.size}`);
