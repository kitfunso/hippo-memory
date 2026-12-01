#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const METRICS = ['lines', 'branches', 'functions', 'statements'];

export function checkFloors(summary, thresholds) {
  return METRICS.map((metric) => {
    const floor = thresholds?.[metric];
    const pct = summary?.total?.[metric]?.pct;
    if (!Number.isFinite(floor)) throw new Error(`no ${metric} floor in the vitest config`);
    if (!Number.isFinite(pct)) throw new Error(`no ${metric} percentage in the coverage summary`);
    return { metric, pct, floor, ok: pct >= floor };
  });
}

async function main() {
  const [summaryPath = 'coverage/coverage-summary.json'] = process.argv.slice(2);
  if (!existsSync(summaryPath)) {
    console.error(`floors: ${summaryPath} is missing; run npm run test:coverage on the kept suite first`);
    return 2;
  }
  const config = (await import(pathToFileURL(resolve('vitest.config.ts')).href)).default;
  const rows = checkFloors(JSON.parse(readFileSync(summaryPath, 'utf8')), config.test?.coverage?.thresholds);
  for (const r of rows) {
    console.log(`${r.ok ? 'ok   ' : 'BELOW'} ${r.metric.padEnd(10)} ${r.pct.toFixed(2)}% (floor ${r.floor}%)`);
  }
  return rows.every((r) => r.ok) ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`floors: ${error.message}`);
      process.exitCode = 2;
    },
  );
}
