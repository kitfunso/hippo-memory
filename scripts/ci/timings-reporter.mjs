import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { assignShards, shardLoads } from './assign-shards.mjs';

const OUT_FILE = '.vitest/timings.json';

export function moduleKey(root, moduleId) {
  return relative(root, moduleId).replaceAll('\\', '/');
}

export function moduleMs(diagnostic) {
  const { environmentSetupDuration, prepareDuration, collectDuration, setupDuration, duration } = diagnostic;
  return Math.round(environmentSetupDuration + prepareDuration + collectDuration + setupDuration + duration);
}

export function timingsOf(root, modules) {
  const ms = new Map();
  for (const module of modules) {
    const key = moduleKey(root, module.moduleId);
    ms.set(key, (ms.get(key) ?? 0) + moduleMs(module.diagnostic()));
  }
  return Object.fromEntries([...ms].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function predictionLine(timings, count) {
  const loads = shardLoads(assignShards(Object.keys(timings), timings, count), timings);
  const mean = loads.reduce((sum, load) => sum + load, 0) / loads.length;
  const seconds = loads.map((load) => (load / 1000).toFixed(1)).join(', ');
  return `predicted for ${count} shards: ${seconds} s, max/mean ${(Math.max(...loads) / mean).toFixed(3)}`;
}

export default class TimingsReporter {
  onInit(vitest) {
    this.root = vitest.config.root;
  }

  onTestRunEnd(testModules) {
    const timings = timingsOf(this.root, testModules);
    const out = resolve(this.root, OUT_FILE);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(timings, null, 2)}\n`);
    const totalMs = Object.values(timings).reduce((sum, ms) => sum + ms, 0);
    console.log(
      `timings-reporter: wrote ${out} (${Object.keys(timings).length} files, ${(totalMs / 1000).toFixed(1)} s summed)`,
    );
    const count = Number(process.env.TIMINGS_SHARDS);
    if (!Number.isInteger(count) || count < 1) return;
    const line = predictionLine(timings, count);
    console.log(`timings-reporter: ${line} (report only)`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Predicted shard times from this run\n\n${line}\n`);
    }
  }
}
