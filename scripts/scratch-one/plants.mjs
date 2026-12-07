import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const [shardArg, testFiles, out] = process.argv.slice(2);
const [shard, shards] = shardArg.split('/').map(Number);
const files = testFiles.split(',');
const ledger = JSON.parse(readFileSync('tests/property/defect-ledger.json', 'utf8'));
const plants = JSON.parse(readFileSync('tests/property/plants/index.json', 'utf8'));
const state = new Map([...ledger.rows, ...(ledger.intake ?? [])].map((row) => [row.id, row.state]));
const mine = plants.filter((p) => state.get(p.id) === 'proved').filter((_, i) => i % shards === shard - 1);
if (shard === 1) mine.unshift({ id: 'CONTROL-forget-no-op', patch: 'scripts/scratch-one/control-forget.patch', files: ['src/api/memories/forget.ts'], owner: '', build: 'none' });
const sh = (cmd, args, timeout = 15 * 60 * 1000) =>
  spawnSync(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 1 << 28 });
const tail = (r) => `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split('\n').slice(-6).join(' | ');

function build() {
  const r = sh('npx', ['tsc']);
  return { ok: r.status === 0, detail: r.status === 0 ? '' : tail(r) };
}

function vitest(tag) {
  const json = `.one-${tag}.json`;
  rmSync(json, { force: true });
  const started = Date.now();
  const r = sh('npx', ['vitest', 'run', ...files, '--retry=0', '--reporter=json', `--outputFile=${json}`]);
  const seconds = (Date.now() - started) / 1000;
  if (!existsSync(json)) return { verdict: 'error', seconds, detail: r.error?.message ?? tail(r) };
  const rep = JSON.parse(readFileSync(json, 'utf8'));
  const failed = rep.testResults.flatMap((f) =>
    f.assertionResults.filter((a) => a.status === 'failed').map((a) => a.fullName),
  );
  const loadErrors = rep.testResults.filter((f) => f.assertionResults.length === 0 && f.status === 'failed');
  if (loadErrors.length > 0) return { verdict: 'load-error', seconds, detail: loadErrors[0].message?.slice(0, 300) };
  return {
    verdict: failed.length > 0 ? 'caught' : 'missed',
    seconds,
    passed: rep.numPassedTests,
    failed,
  };
}

const results = [];
const built = build();
const clean = built.ok ? vitest('clean') : { verdict: 'error', detail: `build: ${built.detail}` };
results.push({ id: 'clean', ...clean });
for (const plant of mine) {
  const check = sh('git', ['apply', '--check', plant.patch]);
  if (check.status !== 0) {
    results.push({ id: plant.id, verdict: 'error', detail: `apply: ${tail(check)}` });
    continue;
  }
  sh('git', ['apply', plant.patch]);
  const b = build();
  const run = b.ok ? vitest(plant.id) : { verdict: 'error', detail: `build: ${b.detail}` };
  results.push({ id: plant.id, files: plant.files, owner: plant.owner, build: plant.build, ...run });
  const back = sh('git', ['apply', '-R', plant.patch]);
  if (back.status !== 0) throw new Error(`could not revert ${plant.id}: ${tail(back)}`);
  console.log(`${plant.id} ${run.verdict} ${run.seconds ?? ''}`);
}
build();
writeFileSync(out, JSON.stringify({ shard, shards, files, results }, null, 1));
