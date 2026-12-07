import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const [shardArg, mutantsJson, out] = process.argv.slice(2);
const [shard, shards] = shardArg.split('/').map(Number);
const mine = JSON.parse(readFileSync(mutantsJson, 'utf8')).filter((_, i) => i % shards === shard - 1);
const sh = (cmd, args, timeout = 40 * 60 * 1000) =>
  spawnSync(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 1 << 28 });

function vitest(files, tag) {
  if (files.length === 0) return { verdict: 'none' };
  const json = `.mut-${tag}.json`;
  rmSync(json, { force: true });
  const started = Date.now();
  const r = sh('npx', ['vitest', 'run', ...files, '--retry=0', '--bail=1', '--reporter=json', `--outputFile=${json}`]);
  const seconds = (Date.now() - started) / 1000;
  if (r.error?.code === 'ETIMEDOUT') return { verdict: 'killed', how: 'timeout', seconds };
  if (!existsSync(json)) return { verdict: 'killed', how: `no report, exit ${r.status}`, seconds };
  const rep = JSON.parse(readFileSync(json, 'utf8'));
  const failed = rep.numFailedTests + rep.numFailedTestSuites + (rep.numTotalTestSuites === 0 ? 1 : 0);
  return { verdict: failed > 0 || r.status !== 0 ? 'killed' : 'survived', seconds, exit: r.status };
}

const results = [];
for (const m of mine) {
  const lines = readFileSync(m.src, 'utf8').split('\n');
  const original = lines[m.line - 1];
  lines[m.line - 1] = original.replace(m.from, m.to);
  writeFileSync(m.src, lines.join('\n'));
  const built = sh('npx', ['tsc']);
  let row;
  if (built.status !== 0) {
    row = { id: m.id, verdict: 'invalid', detail: 'tsc failed' };
  } else {
    const after = vitest(m.keptFiles, `${m.id}-kept`);
    const before = after.verdict === 'killed' ? after : vitest(m.deletedFiles, `${m.id}-deleted`);
    row = {
      id: m.id,
      killedAfter: after.verdict === 'killed',
      killedBefore: after.verdict === 'killed' || before.verdict === 'killed',
      after,
      before: after.verdict === 'killed' ? 'same as after' : before,
    };
  }
  lines[m.line - 1] = original;
  writeFileSync(m.src, lines.join('\n'));
  results.push(row);
  console.log(`${m.id} ${row.verdict ?? `after ${row.killedAfter} before ${row.killedBefore}`}`);
}
sh('npx', ['tsc']);
writeFileSync(out, JSON.stringify({ shard, shards, results }, null, 1));
