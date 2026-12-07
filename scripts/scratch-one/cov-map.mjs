import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const [shardArg, listFile, out] = process.argv.slice(2);
const [shard, shards] = shardArg.split('/').map(Number);
const all = readFileSync(listFile, 'utf8').split(/\r?\n/).filter(Boolean);
const mine = all.filter((_, i) => i % shards === shard - 1);
const root = process.cwd();
const OFF = ['lines', 'branches', 'functions', 'statements'].map((k) => `--coverage.thresholds.${k}=0`);

function compact(final) {
  const units = {};
  for (const [abs, f] of Object.entries(final)) {
    const s = Object.keys(f.s).filter((id) => f.s[id] > 0);
    const b = [];
    for (const [id, arms] of Object.entries(f.b)) arms.forEach((n, arm) => n > 0 && b.push(`${id}.${arm}`));
    if (s.length || b.length) units[relative(root, abs).replaceAll('\\', '/')] = { s, b };
  }
  return units;
}

function shape(final) {
  const maps = {};
  for (const [abs, f] of Object.entries(final)) {
    const lines = {};
    for (const [id, loc] of Object.entries(f.statementMap)) lines[id] = loc.start.line;
    maps[relative(root, abs).replaceAll('\\', '/')] = { lines, branches: Object.fromEntries(Object.entries(f.b).map(([id, a]) => [id, a.length])) };
  }
  return maps;
}

const rows = [];
let maps = null;
for (const file of mine) {
  const dir = join('.covmap', String(rows.length));
  const report = join(dir, 'run.json');
  const started = Date.now();
  const r = spawnSync(
    'npx',
    ['vitest', 'run', file, '--coverage', '--coverage.reporter=json', `--coverage.reportsDirectory=${dir}`, ...OFF,
      '--reporter=json', `--outputFile=${report}`],
    { encoding: 'utf8', timeout: 20 * 60 * 1000, maxBuffer: 1 << 28 },
  );
  const seconds = (Date.now() - started) / 1000;
  const covFile = join(dir, 'coverage-final.json');
  let tests = null;
  if (existsSync(report)) {
    const rep = JSON.parse(readFileSync(report, 'utf8'));
    tests = { passed: rep.numPassedTests, failed: rep.numFailedTests, skipped: rep.numPendingTests + rep.numTodoTests };
  }
  if (!existsSync(covFile)) {
    rows.push({ file, seconds, tests, error: (r.stderr ?? '').split('\n').slice(-5).join(' | ') });
  } else {
    const final = JSON.parse(readFileSync(covFile, 'utf8'));
    if (maps === null) maps = shape(final);
    rows.push({ file, seconds, tests, units: compact(final) });
  }
  rmSync(dir, { recursive: true, force: true });
  console.log(`${file} ${seconds.toFixed(1)}s ${tests ? `${tests.passed}/${tests.failed}` : 'no report'}`);
}
writeFileSync(out, JSON.stringify({ shard, shards, maps, rows }));
