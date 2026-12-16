#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
import { assignShards, shardLoads } from './assign-shards.mjs';
import { moduleKey } from './timings-reporter.mjs';

const FILES_FILE = '.vitest/test-files.json';
const TIMINGS_FILE = 'tests/timings.json';
const MAX_OVER_MEAN = 1.15;
const REFRESH = `Refresh tests/timings.json from the test-timings artifact: dir=$(mktemp -d) && gh run download ${process.env.GITHUB_RUN_ID || '<run id>'} -n test-timings -D "$dir" && cp "$dir/timings.json" tests/timings.json && rm -r "$dir"`;

const count = Number(process.argv[2]);
if (!Number.isInteger(count) || count < 1) {
  console.error('check-timings: usage: node scripts/ci/check-timings.mjs <shard count>');
  process.exit(1);
}

function readJson(file, problems) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    problems.push(`${file} is not readable JSON: ${error.message}`);
    return undefined;
  }
}

const isTimes = (value) =>
  value instanceof Object &&
  !Array.isArray(value) &&
  Object.values(value).every((ms) => Number.isFinite(ms) && ms >= 0);

function inputs() {
  const problems = [];
  const timings = readJson(TIMINGS_FILE, problems);
  const listed = readJson(FILES_FILE, problems);
  if (timings !== undefined && !isTimes(timings)) {
    problems.push(`${TIMINGS_FILE} must map each test file to a time in milliseconds`);
  }
  if (
    listed !== undefined &&
    !(Array.isArray(listed) && listed.length > 0 && listed.every((entry) => Boolean(entry?.file)))
  ) {
    problems.push(
      `${FILES_FILE} must hold the output of: npx vitest list --filesOnly --json, with at least one test file`,
    );
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(`check-timings: ${problem}`);
    process.exit(1);
  }
  const files = [...new Set(listed.map((entry) => moduleKey(process.cwd(), entry.file)))].sort();
  return { timings, files };
}

const { timings, files } = inputs();
const missing = files.filter((file) => !Object.hasOwn(timings, file));
const loads = shardLoads(assignShards(files, timings, count), timings);
const mean = loads.reduce((sum, load) => sum + load, 0) / loads.length;
const ratio = Math.max(...loads) / mean;
const seconds = loads.map((load) => (load / 1000).toFixed(1));
seconds.forEach((value, i) => console.log(`check-timings: shard ${i + 1}/${count} predicted ${value} s`));
console.log(`check-timings: predicted max/mean ${ratio.toFixed(3)} (limit ${MAX_OVER_MEAN})`);

if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = seconds.map((value, i) => `| ${i + 1}/${count} | ${value} |`).join('\n');
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `### Predicted shard times (tests/timings.json)\n\n| Shard | Predicted seconds |\n| --- | --- |\n${rows}\n\npredicted max/mean ${ratio.toFixed(3)} (limit ${MAX_OVER_MEAN})\n`,
  );
}

const failures = [];
if (missing.length > 0) {
  failures.push(
    `${missing.length} test file(s) the shards run have no time in ${TIMINGS_FILE}, so each weighs the median:\n  ${missing.join('\n  ')}\n${REFRESH}`,
  );
}
if (ratio > MAX_OVER_MEAN) {
  failures.push(
    `the slowest shard is predicted at ${ratio.toFixed(3)} times the mean, above ${MAX_OVER_MEAN}. ${REFRESH}`,
  );
}
// Balance costs speed, never a wrong result; each release PR refreshes the file.
for (const failure of failures) {
  console.log(`::warning::check-timings: ${failure.replaceAll('\n', '%0A')}`);
}
