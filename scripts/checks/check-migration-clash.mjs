#!/usr/bin/env node
// Two open PRs that add the same migration version each pass alone, and the second to land breaks the migration line.
// The older PR keeps its number, so two open PRs never block each other.

import { execFileSync } from 'node:child_process';
import { isMainModule } from '../lib/is-main-module.mjs';

const MIGRATIONS_DIR = 'src/db/migrations';
const MIGRATION_FILE = /^src\/db\/migrations\/v(\d+)\.ts$/;
const SKIP_PREFIX = 'check-migration-clash: skipped,';

// Each row is [reason, test(err, text)]; these are the machine's failures, so the check skips instead of failing.
const GH_SKIPS = [
  ['gh is not installed', (e) => e.code === 'ENOENT'],
  ['gh is not logged in', (e, text) => e.status === 4 || /not logged in|gh auth login|authentication/i.test(text)],
  [
    'gh cannot reach GitHub',
    (e, text) =>
      /^(ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN)$/.test(e.code ?? '') ||
      /could not resolve|error connecting|TLS handshake timeout|i\/o timeout|HTTP 5\d\d|rate limit/i.test(text),
  ],
];

/** A one-line reason to skip for a gh failure that is the machine's, or null when the failure is a bug. */
export function ghSkipReason(err) {
  const text = `${err.stderr ?? ''} ${err.message ?? ''}`;
  return GH_SKIPS.find(([, matches]) => matches(err, text))?.[0] ?? null;
}

const migrationVersion = (path) => Number(MIGRATION_FILE.exec(path)?.[1] ?? 0);
const prPaths = (pr) => pr.files.map((file) => file.path);

/** Which of `mine` master or an older PR holds already, and the first free version; `own` is this PR's number or null. */
export function findClashes({ mine, onMaster, prs, own }) {
  const older = prs.filter((pr) => pr.number !== own && (own == null || pr.number < own));
  const owners = (path) => [
    ...(onMaster.includes(path) ? ['origin/master'] : []),
    ...older.filter((pr) => prPaths(pr).includes(path)).map((pr) => `PR #${pr.number}`),
  ];
  const clashes = mine.flatMap((file) => {
    const holders = owners(file);
    return holders.length === 0 ? [] : [{ file, owner: holders.join(' and ') }];
  });
  const known = [...onMaster, ...older.flatMap(prPaths)];
  return { clashes, nextFree: 1 + Math.max(0, ...known.map(migrationVersion)) };
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const lines = (text) => (text === '' ? [] : text.split('\n'));

function listOpenPrs() {
  const json = execFileSync(
    'gh',
    ['pr', 'list', '--state', 'open', '--limit', '200', '--json', 'number,headRefName,headRefOid,files'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 },
  );
  return JSON.parse(json);
}

// The lander and GitHub's pull_request checkout test a detached merge commit: parent 1 is master, parent 2 the PR head.
function prHeadOfMerge() {
  try {
    return git('rev-parse', '-q', '--verify', 'HEAD^2');
  } catch {
    return null;
  }
}

function stop(message, code = 0) {
  (code === 0 ? console.log : console.error)(message);
  process.exit(code);
}

function main() {
  try {
    git('rev-parse', '--verify', '-q', 'origin/master');
  } catch {
    stop(`${SKIP_PREFIX} no origin/master to compare with`);
  }
  const added = git('diff', '--diff-filter=A', '--name-only', 'origin/master...HEAD', '--', `${MIGRATIONS_DIR}/`);
  const mine = lines(added).filter((path) => MIGRATION_FILE.test(path));
  if (mine.length === 0) stop('check-migration-clash: no new migration');

  let prs;
  try {
    prs = listOpenPrs();
  } catch (err) {
    const reason = ghSkipReason(err);
    if (reason) stop(`${SKIP_PREFIX} ${reason}`);
    stop(
      `check-migration-clash: gh failed: ${
        String(err.stderr || err.message)
          .trim()
          .split('\n')[0]
      }`,
      2,
    );
  }
  const branch = git('branch', '--show-current');
  const heads = [git('rev-parse', 'HEAD'), prHeadOfMerge()].filter(Boolean);
  const ownPr =
    prs.find((pr) => branch && pr.headRefName === branch) ?? prs.find((pr) => heads.includes(pr.headRefOid));
  if (!ownPr && !branch) stop(`${SKIP_PREFIX} detached HEAD with no matching PR`);

  const onMaster = lines(git('ls-tree', '-r', '--name-only', 'origin/master', '--', `${MIGRATIONS_DIR}/`));
  const { clashes, nextFree } = findClashes({ mine, onMaster, prs, own: ownPr?.number ?? null });
  if (clashes.length === 0) stop('check-migration-clash: no clash with master or an older open PR. OK.');
  console.error('');
  console.error('MIGRATION CLASH: a migration version you add is already taken.');
  clashes.forEach(({ file, owner }, i) => console.error(`  ${file} is also in ${owner}: renumber to v${nextFree + i}`));
  console.error(
    'Fix: rename the file, its `version` and its entry in src/db/migrations/index.ts, then merge master again.',
  );
  console.error('');
  process.exit(1);
}

if (isMainModule(import.meta.url)) main();
