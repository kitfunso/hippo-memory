#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const vitestPkgPath = require.resolve('vitest/package.json');
const vitestBin = path.join(path.dirname(vitestPkgPath), require(vitestPkgPath).bin.vitest);
const owners = JSON.parse(readFileSync(new URL('./windows-owners.json', import.meta.url), 'utf8'));

const files = owners.map((owner) => owner.file);
console.log(`windows-tests: ${files.length} test files from scripts/ci/windows-owners.json`);
const run = spawnSync(process.execPath, [vitestBin, 'run', ...files], { stdio: 'inherit' });
if (run.error) console.error(`windows-tests: vitest did not start: ${run.error.message}`);
process.exit(run.status ?? 1);
