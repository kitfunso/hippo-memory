#!/usr/bin/env node
// Refuses a pull request that fixes a bug in src/ and neither lists it in the defect ledger nor says why not.
import { execFileSync } from 'node:child_process';
import { gitEnv } from '../lib/git-env.mjs';
import { isMainModule } from '../lib/is-main-module.mjs';
import { LEDGER_FILE } from './ledger.mjs';

const FIX_TITLE = /^fix(es|ed)?\b/i;
// The template's own <reason> is no reason.
const REASON_ADDED = /^\+[ \t]*(?:[-*] )?No ledger row:[ \t]*[^\s<]/m;

const NOTES = [':(top,glob)changelog.d/*.md', ':(top,exclude)changelog.d/README.md'];

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', env: gitEnv(), maxBuffer: 256 * 1024 * 1024 });
}

// Master against the merge result is what a squash lands; a branch cut from another fix also carries that one's commits.
function landed(master, merged, paths, ...options) {
  return git(['diff', '--no-color', '--no-ext-diff', '--no-renames', ...options, master, merged, '--', ...paths]);
}

function fixTitles(master, merged, prTitle) {
  const files = landed(master, merged, [':(top)src'], '--name-only', '-z').split('\0').filter(Boolean);
  if (files.length === 0) return [];
  const paths = files.map((file) => `:(top,literal)${file}`);
  const log = git(['log', '--no-merges', '--full-history', '--format=%s', `${master}..${merged}`, '--', ...paths]);
  return [...new Set([prTitle.trim(), ...log.split('\n')])].filter((title) => FIX_TITLE.test(title));
}

function rowsAt(revision) {
  const ledger = JSON.parse(git(['show', `${revision}:${LEDGER_FILE}`]));
  return [...ledger.rows, ...ledger.intake].map((row) => JSON.stringify(row));
}

function unlistedFixes(master, merged, prTitle) {
  const titles = fixTitles(master, merged, prTitle);
  if (titles.length === 0) return [];
  const before = new Set(rowsAt(master));
  if (rowsAt(merged).some((row) => !before.has(row))) return [];
  return REASON_ADDED.test(landed(master, merged, NOTES)) ? [] : titles;
}

function refusal(titles) {
  return [
    `require-row: this pull request fixes a bug in src/: add a row to "intake" in ${LEDGER_FILE}, ` +
      'or a line "No ledger row: <reason>" to its note in changelog.d/.',
    'How to write a row: "Add a row" in tests/property/README.md. The titles that say fix:',
    ...titles.map((title) => `  ${title}`),
  ].join('\n');
}

if (isMainModule(import.meta.url)) {
  try {
    const [master, merged, ...rest] = process.argv.slice(2);
    if (!merged || rest.length > 0) throw new Error('usage: require-row.mjs <master> <master with the branch merged>');
    const titles = unlistedFixes(master, merged, process.env.PR_TITLE ?? '');
    if (titles.length === 0) console.log('require-row: no fix in src/ is missing from the defect ledger.');
    else {
      console.error(refusal(titles));
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(`require-row failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
  }
}
