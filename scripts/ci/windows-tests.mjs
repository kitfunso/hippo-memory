#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { assignShards } from './assign-shards.mjs';

const require = createRequire(import.meta.url);
const vitestPkgPath = require.resolve('vitest/package.json');
const vitestBin = path.join(path.dirname(vitestPkgPath), require(vitestPkgPath).bin.vitest);
const owners = JSON.parse(readFileSync(new URL('./windows-owners.json', import.meta.url), 'utf8'));

const [part, count] = (process.argv[2] ?? '1/1').split('/').map(Number);
if (!(Number.isInteger(part) && Number.isInteger(count) && part >= 1 && part <= count)) {
  console.error('windows-tests: usage: node scripts/ci/windows-tests.mjs [<part>/<count>]');
  process.exit(1);
}
const timings = JSON.parse(readFileSync(new URL('../../tests/timings.json', import.meta.url), 'utf8'));
const files = assignShards(
  owners.map((owner) => owner.file),
  timings,
  count,
)[part - 1];
if (files.length === 0) {
  console.error(
    `windows-tests: part ${part}/${count} holds no test file; vitest with no file would run the whole suite`,
  );
  process.exit(1);
}
console.log(
  `windows-tests: part ${part}/${count}, ${files.length} of ${owners.length} test files from scripts/ci/windows-owners.json`,
);
const run = spawnSync(process.execPath, [vitestBin, 'run', ...files], { stdio: 'inherit' });
if (run.error) console.error(`windows-tests: vitest did not start: ${run.error.message}`);
process.exit(run.status ?? 1);
