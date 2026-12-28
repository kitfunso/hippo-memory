#!/usr/bin/env node
// Refuses a range that fixes a bug in src/ and neither lists it in the defect ledger nor says why not.
import { execFileSync } from 'node:child_process';
import { gitEnv } from '../lib/git-env.mjs';
import { isMainModule } from '../lib/is-main-module.mjs';
import { LEDGER_FILE } from './ledger.mjs';

const FIX_TITLE = /^fix(es|ed)?\b/i;
const REASON_ADDED = /^\+[ \t]*(?:[-*] )?No ledger row:[ \t]*\S/m;
const NOTES = [':(top,glob)changelog.d/*.md', ':(top,exclude)changelog.d/README.md'];

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', env: gitEnv(), maxBuffer: 256 * 1024 * 1024 });
}

function fixTitles(base, head, prTitle) {
  const range = `${base}..${head}`;
  const log = git(['log', '--no-merges', '--full-history', '--format=%s', range, '--', ':(top)src']);
  if (log === '') return [];
  return [...new Set([prTitle.trim(), ...log.split('\n')])].filter((title) => FIX_TITLE.test(title));
}

function rowsAt(revision) {
  const ledger = JSON.parse(git(['show', `${revision}:${LEDGER_FILE}`]));
  return [...ledger.rows, ...ledger.intake].map((row) => JSON.stringify(row));
}

function unlistedFixes(base, head, prTitle) {
  const fixes = fixTitles(base, head, prTitle);
  if (fixes.length === 0) return [];
  // Measured from the fork point, so a row master gained since then does not count for this branch.
  const fork = git(['merge-base', base, head]).trim();
  const before = new Set(rowsAt(fork));
  if (rowsAt(head).some((row) => !before.has(row))) return [];
  const notes = git(['diff', '--no-color', '--no-ext-diff', '--no-renames', fork, head, '--', ...NOTES]);
  return REASON_ADDED.test(notes) ? [] : fixes;
}

function refusal(fixes) {
  return [
    `require-row: these titles fix a bug in src/, and ${LEDGER_FILE} has no new or changed row:`,
    ...fixes.map((line) => `  ${line}`),
    'Do one of these two, then commit:',
    `  1. Add a row to "intake" in ${LEDGER_FILE}; see "Add a row" in tests/property/README.md.`,
    '  2. If the fix needs no row, add this line to changelog.d/<branch-with-dashes>.md:',
    '     No ledger row: <reason>',
  ].join('\n');
}

if (isMainModule(import.meta.url)) {
  try {
    const [base, head, ...rest] = process.argv.slice(2);
    if (!head || rest.length > 0) throw new Error('usage: require-row.mjs <base> <head>');
    const fixes = unlistedFixes(base, head, process.env.PR_TITLE ?? '');
    if (fixes.length === 0) console.log('require-row: no fix in src/ is missing from the defect ledger.');
    else {
      console.error(refusal(fixes));
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(`require-row failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
  }
}
