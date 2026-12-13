#!/usr/bin/env node
// CI lint gate. The repo carries hundreds of older oxlint hits, so a plain `oxlint` exit code would fail
// every PR; instead each rule's hit count may fall but never rise above .oxlint-baseline.json.
// After fixing hits, `node scripts/checks/check-lint-ratchet.mjs --update` lowers the baseline.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASELINE = '.oxlint-baseline.json';
const OXLINT = 'node_modules/oxlint/bin/oxlint';
const DIRECTIVES_PLUGIN = fileURLToPath(new URL('./lint-directives-plugin.mjs', import.meta.url));
const CATEGORIES = ['correctness', 'suspicious', 'pedantic', 'perf', 'style', 'restriction', 'nursery'];

function oxlintJson(...args) {
  const run = spawnSync(process.execPath, [OXLINT, ...args, '-f', 'json'], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  return JSON.parse(run.stdout);
}

function disableDirectives() {
  const dir = mkdtempSync(join(tmpdir(), 'hippo-lint-directives-'));
  try {
    const out = join(dir, 'out');
    mkdirSync(out);
    const config = join(dir, 'directives.json');
    writeFileSync(
      config,
      JSON.stringify({
        jsPlugins: [DIRECTIVES_PLUGIN.replaceAll('\\', '/')],
        categories: Object.fromEntries(CATEGORIES.map((c) => [c, 'off'])),
        rules: { 'directives/record': ['error', { out }] },
      }),
    );
    const { ignorePatterns = [] } = JSON.parse(readFileSync('.oxlintrc.json', 'utf8'));
    const ignores = ignorePatterns.map((pattern) => `--ignore-pattern=${pattern}`);
    const run = oxlintJson('-c', config, ...ignores);
    if (run.diagnostics.length > 0) throw new Error(`directive count failed: ${run.diagnostics[0].message}`);
    return readdirSync(out).flatMap((name) => JSON.parse(readFileSync(join(out, name), 'utf8')).directives);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function countDirectives(counts) {
  for (const names of disableDirectives()) {
    for (const name of names) {
      const key = `disable-directive(${name})`;
      counts[key] = (counts[key] ?? 0) + 1;
    }
  }
}

const report = oxlintJson();
const counts = {};
for (const d of report.diagnostics) counts[d.code] = (counts[d.code] ?? 0) + 1;
countDirectives(counts);
const sorted = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));

if (process.argv.includes('--update')) {
  writeFileSync(BASELINE, JSON.stringify(sorted, null, 2) + '\n');
  console.log(`Wrote ${BASELINE}: ${report.diagnostics.length} hits over ${Object.keys(sorted).length} rules.`);
  process.exit(0);
}

const baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : {};
const rose = Object.entries(sorted).filter(([rule, n]) => n > (baseline[rule] ?? 0));
const fell = Object.entries(baseline).filter(([rule, n]) => (sorted[rule] ?? 0) < n);

if (rose.length > 0) {
  console.error('oxlint hits rose above the baseline:');
  for (const [rule, n] of rose) console.error(`  ${rule}: ${baseline[rule] ?? 0} -> ${n}`);
  console.error(
    'Run `npx oxlint` and fix the new hits in the files you changed; a disable-directive(rule) line is a new oxlint-disable or eslint-disable comment to remove.',
  );
  process.exit(1);
}
if (fell.length > 0) {
  console.log(
    `${fell.length} rules fell below the baseline; run \`node scripts/checks/check-lint-ratchet.mjs --update\` to lock that in.`,
  );
}
console.log(`Lint ratchet OK: ${report.diagnostics.length} hits, none above ${BASELINE}.`);
