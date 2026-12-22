#!/usr/bin/env node
// A store's floor rises to one of these constants when it first uses that schema, so each must name a release that
// ships the schema: an older binary would open the store and misread it. Wired beside check-manifest-versions.mjs.

import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const VERSION_TS = 'src/base/util/version.ts';
const MIGRATIONS_INDEX = 'src/db/migrations/index.ts';
// A floor that names a symbol needs a release that holds it: its schema alone does not tell.
const SYMBOL_FILE = 'src/store/sqlite/sessions/private-reads.ts';
const FLOORS = [
  ['EXPIRING_KEYS_MIN_BINARY', 53],
  ['TASK_OWNER_MIN_BINARY', 54],
  ['LEAD_IN_MIN_BINARY', 64],
  ['PRIVATE_READS_MIN_BINARY', 70],
  ['WINDOW_READS_MIN_BINARY', 70, 'linkSessionWindow'],
];

const FIX =
  "in the release that first ships a floor's schema, set that constant in src/base/util/version.ts to that release.";

function fail(message, fix = FIX) {
  console.error('');
  console.error(`BINARY FLOOR: ${message}`);
  console.error(`Fix: ${fix}`);
  console.error('');
  process.exit(1);
}

/** Plain x.y.z as numbers, or null for anything else. */
function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function isAbove(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

function git(...args) {
  return spawnSync('git', args, { encoding: 'utf-8' });
}

const packageVersion = JSON.parse(readFileSync('package.json', 'utf8')).version;
const packageParts = parseVersion(String(packageVersion));
const versionSource = readFileSync(VERSION_TS, 'utf8');
const floors = FLOORS.map(([name, schema, symbol]) => {
  const floor = new RegExp(`export const ${name} = '([^']+)'`).exec(versionSource)?.[1];
  if (floor === undefined) fail(`${name} not found in ${VERSION_TS}.`);
  const floorParts = parseVersion(floor);
  if (!floorParts || !packageParts) {
    fail(`expected plain x.y.z versions, got ${name} ${floor} and package ${packageVersion}.`);
  }
  // A floor above the running binary would lock the binary out of every store that reaches it.
  if (isAbove(floorParts, packageParts)) fail(`${name} ${floor} is above the package version ${packageVersion}.`);
  return { name, schema, symbol, floor };
});

// With no tags every check below passes by finding nothing, so a shallow clone must fail rather than pass.
const tagList = git('tag', '--list');
if (tagList.status !== 0) fail(`git tag --list failed: ${tagList.stderr.trim()}`);
const tags = new Set(
  tagList.stdout
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean),
);
if (tags.size === 0) {
  fail('no git tags in this checkout, so no floor can be checked; fetch with tags (fetch-depth: 0).');
}

function tagHolds(tag, symbol) {
  const file = git('show', `${tag}:${SYMBOL_FILE}`);
  return file.status === 0 && new RegExp(`\\b${symbol}\\b`).test(file.stdout);
}

const pending = new Set();
for (const { name, schema, symbol, floor } of floors) {
  const tag = `v${floor}`;
  // An untagged floor can only be the release being cut; any other untagged version was never checked against a schema.
  if (!tags.has(tag)) {
    if (floor !== packageVersion) {
      fail(`${name} ${floor} names no release tag and is not the package version ${packageVersion}.`);
    }
    continue;
  }
  const index = git('show', `${tag}:${MIGRATIONS_INDEX}`);
  if (index.status !== 0 || !new RegExp(`\\bv${schema}\\b`).test(index.stdout)) {
    fail(`release ${tag} does not ship schema v${schema}, so it cannot be ${name}.`);
  }
  if (symbol === undefined || tagHolds(tag, symbol)) continue;
  // Master between the merge and the release: the package's own release does not hold the symbol yet.
  const current = `v${packageVersion}`;
  if (!tags.has(current) || tagHolds(current, symbol)) {
    const fix = `set ${name} in ${VERSION_TS} to the first release that holds ${symbol}.`;
    fail(`release ${tag} does not hold ${symbol}, so it cannot be ${name}.`, fix);
  }
  pending.add(name);
  console.log(`set ${name} in the release PR`);
}

for (const { name, schema, floor } of floors.filter((f) => !pending.has(f.name))) {
  console.log(
    `${name} ${floor}: at or below package ${packageVersion}, and no release before schema v${schema} carries it. OK.`,
  );
}
