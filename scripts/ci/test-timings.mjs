#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';

const [reportPath, outPath = 'tests/timings.json'] = process.argv.slice(2);

function fail(message) {
  console.error(`test-timings: ${message}`);
  process.exit(1);
}

if (!reportPath) fail('usage: node scripts/ci/test-timings.mjs <vitest json report> [out, default tests/timings.json]');

function repoPath(name) {
  const match = /(?:^|\/)(tests\/.+)$/.exec(name.replaceAll('\\', '/'));
  if (!match) fail(`${name} has no tests/ segment, so it has no repo-relative path`);
  return match[1];
}

function timingsOf(report) {
  if (!Array.isArray(report.testResults) || report.testResults.length === 0) {
    fail(`${reportPath} has no testResults; write it with: vitest --reporter=json --outputFile=<file>`);
  }
  const ms = new Map();
  for (const file of report.testResults) {
    const key = repoPath(file.name);
    ms.set(key, (ms.get(key) ?? 0) + Math.round(file.endTime - file.startTime));
  }
  return Object.fromEntries([...ms].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

const timings = timingsOf(JSON.parse(readFileSync(reportPath, 'utf8')));
writeFileSync(outPath, `${JSON.stringify(timings, null, 2)}\n`);
const totalMs = Object.values(timings).reduce((sum, v) => sum + v, 0);
console.log(
  `test-timings: wrote ${outPath} (${Object.keys(timings).length} files, ${(totalMs / 1000).toFixed(1)} s summed)`,
);
