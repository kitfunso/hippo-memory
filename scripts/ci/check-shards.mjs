#!/usr/bin/env node
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assignShards, shardLoads } from './assign-shards.mjs';
import { moduleKey } from './timings-reporter.mjs';

const BLOB_DIR = '.vitest/blob';
const TIME_DIR = '.vitest/shard-time';
const FILES_FILE = '.vitest/test-files.json';
const TIMINGS_FILE = 'tests/timings.json';
const MAX_OVER_MEAN = 1.15;
const REFRESH =
  'Refresh tests/timings.json from the newest green master run: gh run download <run id> -n test-timings -D tests';

const count = Number(process.argv[2]);
if (!Number.isInteger(count) || count < 1) {
  console.error('check-shards: usage: node scripts/ci/check-shards.mjs <shard count>');
  process.exit(1);
}

function namesIn(dir) {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

function shardOf(name, pattern) {
  const match = pattern.exec(name);
  const shard = match && (match[2] === undefined || Number(match[2]) === count) ? Number(match[1]) : null;
  return shard !== null && shard >= 1 && shard <= count ? shard : null;
}

function blobProblems() {
  const problems = [];
  const seen = new Set();
  for (const name of namesIn(BLOB_DIR)) {
    const shard = shardOf(name, /^blob-(\d+)-(\d+)\.json$/);
    if (shard === null) {
      problems.push(`${BLOB_DIR}/${name} is not one of blob-1-${count}.json to blob-${count}-${count}.json`);
    } else {
      seen.add(shard);
    }
  }
  for (let shard = 1; shard <= count; shard++) {
    if (!seen.has(shard)) {
      problems.push(`shard ${shard}: no blob in ${BLOB_DIR}; its test job did not upload blob-${shard}`);
    }
  }
  return problems;
}

function readSeconds(shard, name, problems) {
  try {
    const record = JSON.parse(readFileSync(join(TIME_DIR, name), 'utf8'));
    if (record.shard !== shard || !Number.isFinite(record.seconds) || record.seconds < 0) {
      problems.push(`${TIME_DIR}/${name} must hold {"shard":${shard},"seconds":<number>}`);
      return null;
    }
    return record.seconds;
  } catch (error) {
    problems.push(`${TIME_DIR}/${name} is not readable JSON: ${error.message}`);
    return null;
  }
}

function timeProblems() {
  const names = namesIn(TIME_DIR);
  const problems = [];
  const seconds = [];
  for (const name of names) {
    if (shardOf(name, /^shard-(\d+)\.json$/) === null) {
      problems.push(`${TIME_DIR}/${name} is not one of shard-1.json to shard-${count}.json`);
    }
  }
  for (let shard = 1; shard <= count; shard++) {
    const name = `shard-${shard}.json`;
    if (!names.includes(name)) {
      problems.push(`shard ${shard}: no ${TIME_DIR}/${name}; its test job did not upload shard-time-${shard}`);
      continue;
    }
    const value = readSeconds(shard, name, problems);
    if (value !== null) seconds.push(value);
  }
  return { problems, seconds };
}

function readJson(file, problems) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    problems.push(`${file} is not readable JSON: ${error.message}`);
    return null;
  }
}

function planOf() {
  const problems = [];
  const timings = readJson(TIMINGS_FILE, problems);
  const listed = readJson(FILES_FILE, problems);
  if (listed !== null && !(Array.isArray(listed) && listed.every((entry) => Boolean(entry?.file)))) {
    problems.push(`${FILES_FILE} must hold the output of: npx vitest list --filesOnly --json`);
    return { problems };
  }
  if (timings === null || listed === null) return { problems };
  const files = [...new Set(listed.map((entry) => moduleKey(process.cwd(), entry.file)))].sort();
  const missing = files.filter((file) => !Object.hasOwn(timings, file));
  const loads = shardLoads(assignShards(files, timings, count), timings);
  return { problems, missing, loads };
}

const { problems: timeIssues, seconds } = timeProblems();
const plan = planOf();
const problems = [...blobProblems(), ...timeIssues, ...plan.problems];
if (problems.length > 0) {
  for (const problem of problems) console.error(`check-shards: ${problem}`);
  process.exit(1);
}

const { missing, loads } = plan;
const predictedMean = loads.reduce((sum, load) => sum + load, 0) / loads.length;
const predictedRatio = Math.max(...loads) / predictedMean;
const max = Math.max(...seconds);
const mean = seconds.reduce((sum, value) => sum + value, 0) / seconds.length;
const ratio = max / mean;
const predicted = loads.map((load) => (load / 1000).toFixed(1));
seconds.forEach((value, i) =>
  console.log(`check-shards: shard ${i + 1}/${count} predicted ${predicted[i]} s, measured ${value} s`),
);
console.log(`check-shards: predicted max/mean ${predictedRatio.toFixed(3)} (limit ${MAX_OVER_MEAN})`);
console.log(
  `check-shards: measured max ${max} s, mean ${mean.toFixed(1)} s, max/mean ${ratio.toFixed(3)} (report only)`,
);

if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = seconds.map((value, i) => `| ${i + 1}/${count} | ${predicted[i]} | ${value} |`).join('\n');
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `### Test shard times\n\n| Shard | Predicted seconds (tests/timings.json) | Measured Vitest step seconds (report only) |\n| --- | --- | --- |\n${rows}\n\npredicted max/mean ${predictedRatio.toFixed(3)} (limit ${MAX_OVER_MEAN}); measured max ${max} s, mean ${mean.toFixed(1)} s, max/mean ${ratio.toFixed(3)}\n`,
  );
}

const failures = [];
if (missing.length > 0) {
  failures.push(
    `${missing.length} test file(s) the shards run have no time in ${TIMINGS_FILE}, so each weighs the median:\n  ${missing.join('\n  ')}\n` +
      'Time them: npx vitest run <those files> --reporter=./scripts/ci/timings-reporter.mjs, then copy their entries from .vitest/timings.json into tests/timings.json',
  );
}
if (predictedRatio > MAX_OVER_MEAN) {
  failures.push(
    `the slowest shard is predicted at ${predictedRatio.toFixed(3)} times the mean, above ${MAX_OVER_MEAN}. ${REFRESH}`,
  );
}
if (failures.length > 0) {
  for (const failure of failures) console.error(`check-shards: ${failure}`);
  process.exit(1);
}
