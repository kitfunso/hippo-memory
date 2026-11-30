#!/usr/bin/env node
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assignShards, shardLoads } from './assign-shards.mjs';

const BLOB_DIR = '.vitest/blob';
const TIME_DIR = '.vitest/shard-time';
const TIMINGS_FILE = 'tests/timings.json';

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

const { problems: timeIssues, seconds } = timeProblems();
const problems = [...blobProblems(), ...timeIssues];
if (problems.length > 0) {
  for (const problem of problems) console.error(`check-shards: ${problem}`);
  process.exit(1);
}

const max = Math.max(...seconds);
const mean = seconds.reduce((sum, value) => sum + value, 0) / seconds.length;
const ratio = max / mean;
seconds.forEach((value, i) => console.log(`check-shards: shard ${i + 1}/${count} ${value} s`));
console.log(`check-shards: max ${max} s, mean ${mean.toFixed(1)} s, max/mean ${ratio.toFixed(3)} (report only)`);

const timings = JSON.parse(readFileSync(TIMINGS_FILE, 'utf8'));
const loads = shardLoads(assignShards(Object.keys(timings), timings, count), timings);
const loadMean = loads.reduce((sum, load) => sum + load, 0) / loads.length;
const predicted = `predicted from ${TIMINGS_FILE}: ${loads.map((load) => (load / 1000).toFixed(1)).join(', ')} s, max/mean ${(Math.max(...loads) / loadMean).toFixed(3)}`;
console.log(`check-shards: ${predicted} (report only)`);

if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = seconds.map((value, i) => `| ${i + 1}/${count} | ${value} |`).join('\n');
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `### Test shard times\n\n| Shard | Vitest step seconds |\n| --- | --- |\n${rows}\n\nmax ${max} s, mean ${mean.toFixed(1)} s, max/mean ${ratio.toFixed(3)}\n\n${predicted}\n`,
  );
}
