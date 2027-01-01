// node time.mjs <old install> <new install> <world> <runs>: the prompt hook, old (A), new (B), old again (C), in turn
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
const [, , oldCopy, newCopy, worldArg, nArg] = process.argv;
const world = resolve(worldArg), home = join(world, 'home'), proj = join(world, 'alder');
const arms = { A: oldCopy, B: newCopy, C: oldCopy };
const env = { ...process.env, HOME: home, USERPROFILE: home, HIPPO_HOME: join(home, '.hippo'), HIPPO_SKIP_SCHEDULE: '1', HIPPO_SKIP_AUTO_INTEGRATIONS: '1', HIPPO_FAKE_NOW: new Date().toISOString() };
const asks = ['why does the photo upload stop when a disk has no room', 'how do I keep the nightly export from losing rows', 'the login page hangs after the token runs out', 'what breaks the search index on a clock change', 'billing worker and two starts at once', 'who moved the mail queue and why', 'map tiles are slow with an empty list', 'release script waits on a held lock'];
const out = { A: [], B: [], C: [] }, ms = { A: [], B: [], C: [] }; let bad = 0;
function run(arm, i) {
  const prompt = `${asks[i % asks.length]}, case ${i}?`;
  const t = performance.now();
  const r = spawnSync(process.execPath, [join(arms[arm], 'bin/hippo.js'), 'context', '--pinned-only', '--format', 'additional-context'], { cwd: proj, env, encoding: 'utf8', input: JSON.stringify({ session_id: `${arm}-${i}`, cwd: proj, hook_event_name: 'UserPromptSubmit', prompt }) });
  const took = performance.now() - t;
  if (r.status !== 0 || r.stderr !== '') { bad++; console.log('BAD', arm, i, r.status, r.stderr.slice(0, 300)); }
  return [took, r.stdout];
}
for (const arm of 'ABC') run(arm, 999);
for (let i = 0; i < Number(nArg); i++) for (let k = 0; k < 3; k++) {
  const arm = 'ABC'[(i + k) % 3]; const [took, text] = run(arm, i); ms[arm].push(took); out[arm].push(text);
}
const at = (a, q) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * q))].toFixed(0);
for (const arm of 'ABC') console.log(arm, 'median', at(ms[arm], 0.5), 'p95', at(ms[arm], 0.95), 'max', at(ms[arm], 1));
const differ = (x, y) => out[x].filter((t, i) => t !== out[y][i]).length;
console.log(`TIME new/old ${(at(ms.B, 0.5) / at(ms.A, 0.5)).toFixed(3)} | old/old ${(at(ms.C, 0.5) / at(ms.A, 0.5)).toFixed(3)} | answers that differ: new/old ${differ('A', 'B')}, old/old ${differ('A', 'C')} of ${nArg} | with text ${out.B.filter((t) => t.length > 200).length} | bad ends ${bad}`);
process.exit(bad ? 1 : 0);
