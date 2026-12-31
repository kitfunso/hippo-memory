#!/usr/bin/env node
// The `version` lifecycle script: `npm version <x> --no-git-tag-version` bumps package.json and the
// lockfile, then this copies the version to the sites npm does not know about.
// check-manifest-versions.mjs runs right after it and stays the publish gate.

import { readFileSync, writeFileSync } from 'node:fs';
import { hookCounts } from './lib/hook-counts.mjs';

const version = JSON.parse(readFileSync('package.json', 'utf8')).version;

const JSON_MANIFESTS = [
  'openclaw.plugin.json',
  'extensions/openclaw-plugin/package.json',
  'extensions/openclaw-plugin/openclaw.plugin.json',
  'server.json',
  'gemini-extension.json',
  'extensions/kiro-power/plugin.json',
  'extensions/cursor-plugin/.cursor-plugin/plugin.json',
  'extensions/vscode/package.json',
];

// server.json also pins each package's version, which the MCP Registry requires for npm packages.
const EVERY_VERSION = new Set(['server.json']);

for (const path of JSON_MANIFESTS) {
  // Replace in place so each file keeps its own layout; the parse catches a nested "version" listed first.
  const pattern = EVERY_VERSION.has(path) ? /("version"\s*:\s*")[^"]*"/g : /("version"\s*:\s*")[^"]*"/;
  const next = readFileSync(path, 'utf8').replace(pattern, `$1${version}"`);
  const parsed = JSON.parse(next);
  if (parsed.version !== version) throw new Error(`${path}: top-level "version" not found`);
  if (EVERY_VERSION.has(path) && !(parsed.packages ?? []).every((p) => p.version === version)) {
    throw new Error(`${path}: a package has no "version"`);
  }
  writeFileSync(path, next);
}

const PLUGIN_YAML = 'extensions/hermes-memory-provider/hippo/plugin.yaml';
const YAML_VERSION = /^(version:[ \t]*).*$/m;
const yaml = readFileSync(PLUGIN_YAML, 'utf8');
if (!YAML_VERSION.test(yaml)) throw new Error(`${PLUGIN_YAML}: top-level "version:" not found`);
writeFileSync(PLUGIN_YAML, yaml.replace(YAML_VERSION, `$1${version}`));

const VERSION_TS = 'src/base/util/version.ts';
const PATTERN = /export const PACKAGE_VERSION = '[^']+'/;
const ts = readFileSync(VERSION_TS, 'utf8');
if (!PATTERN.test(ts)) throw new Error(`${VERSION_TS}: PACKAGE_VERSION not found`);
writeFileSync(VERSION_TS, ts.replace(PATTERN, `export const PACKAGE_VERSION = '${version}'`));

// The website shows the hooks of the published release, so its numbers move here and not with a merge.
const counts = await hookCounts();
writeFileSync('website/src/data/hook-counts.json', `${JSON.stringify({ version, ...counts }, null, 2)}\n`);
const LLMS_TXT = 'website/public/llms.txt';
let llms = readFileSync(LLMS_TXT, 'utf8');
for (const [target, count] of [
  ['`~/.claude/settings.json`', counts.claudeCode],
  ["Codex's `hooks.json`", counts.codex],
]) {
  const [before, after] = llms.split(` hook entries to ${target}`);
  if (after === undefined || !/ \d+$/.test(before)) throw new Error(`${LLMS_TXT}: no hook number for ${target}`);
  llms = `${before.replace(/\d+$/, String(count))} hook entries to ${target}${after}`;
}
writeFileSync(LLMS_TXT, llms);

console.log(
  `Set ${JSON_MANIFESTS.length} manifests, ${PLUGIN_YAML}, ${VERSION_TS} and the website's hook numbers to ${version}.`,
);
