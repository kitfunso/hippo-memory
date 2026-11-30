#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const vitestPkgPath = require.resolve('vitest/package.json');
const vitestBin = path.join(path.dirname(vitestPkgPath), require(vitestPkgPath).bin.vitest);
const cases = JSON.parse(readFileSync(new URL('./hook-harness-cases.json', import.meta.url), 'utf8'));

const files = [...new Set(cases.map((c) => c.file))];
const pattern = cases.map((c) => c.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
console.log(
  `hook-harness: ${cases.length} cases in ${files.length} harness files from scripts/ci/hook-harness-cases.json`,
);
const args = ['run', '--config', 'vitest.eval.config.ts', '--project', 'harness', ...files, '-t', pattern];
const run = spawnSync(process.execPath, [vitestBin, ...args], { stdio: 'inherit' });
if (run.error) console.error(`hook-harness: vitest did not start: ${run.error.message}`);
process.exit(run.status ?? 1);
