#!/usr/bin/env node
// Two open PRs that add the same migration version each pass alone, and the second to land breaks the migration line.
// The older PR keeps its number, so two open PRs never block each other.

import { execFileSync } from 'node:child_process';
import { isMainModule } from '../lib/is-main-module.mjs';

// The test points this at a binary that fails, to run main() end to end without gh.
const GH = process.env.CLASH_CHECK_GH ?? 'gh';
const MIGRATIONS_DIR = 'src/db/migrations';
const MIGRATION_FILE = /^src\/db\/migrations\/v(\d+)\.ts$/;
const SKIP_PREFIX = 'check-migration-clash: skipped,';

// shortcut: a wrong gh argument also skips (its reason prints in the pre-push and CI logs); add a gh argument test if that ever happens.
/** A one-line reason to skip for a gh failure; a gh failure of any kind never blocks. */
export function ghSkipReason(err) {
  const text = `${err.stderr ?? ''}\n${err.message ?? ''}`;
  if (err.code === 'ENOENT') return 'gh is not installed';
  if (err.status === 4 || /not logged in|gh auth login|authentication/i.test(text)) return 'gh is not logged in';
  const firstLine = text.split('\n').find((line) => line.trim() !== '') ?? '';
  return `gh failed: ${firstLine.trim().slice(0, 160)}`;
}

const migrationVersion = (path) => Number(MIGRATION_FILE.exec(path)?.[1] ?? 0);
const prPaths = (pr) => pr.files.map((file) => file.path);

/** Which of `mine` master or an older PR holds already, and the first free version; `own` is this PR's number or null,
 * `below` the other PRs whose commits this branch holds. */
export function findClashes({ mine, onMaster, prs, own, below = [] }) {
  const others = prs.filter((pr) => pr.number !== own);
  const older = others.filter((pr) => !below.includes(pr.number) && (own == null || pr.number < own));
  const owners = (path) => [
    ...(onMaster.includes(path) ? ['origin/master'] : []),
    ...older.filter((pr) => prPaths(pr).includes(path)).map((pr) => `PR #${pr.number}`),
  ];
  const clashes = mine.flatMap((file) => {
    const holders = owners(file);
    return holders.length === 0 ? [] : [{ file, owner: holders.join(' and ') }];
  });
  const stacked = others.filter((pr) => below.includes(pr.number));
  const known = [...onMaster, ...[...older, ...stacked].flatMap(prPaths)];
  return { clashes, nextFree: 1 + Math.max(0, ...known.map(migrationVersion)) };
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const lines = (text) => (text === '' ? [] : text.split('\n'));

// Three dots list what this branch added; two dots drop a file master holds as the same blob (a squash-merged base).
function addedMigrations() {
  const diff = (...args) => lines(git('diff', '--no-renames', '--name-only', ...args, '--', `${MIGRATIONS_DIR}/`));
  const differs = new Set(diff('origin/master', 'HEAD'));
  return diff('--diff-filter=A', 'origin/master...HEAD').filter(
    (path) => MIGRATION_FILE.test(path) && differs.has(path),
  );
}

/** This branch's PR number (or null), and every open PR whose head is a commit of this branch. */
function ownPrs(prs, branch, mine) {
  const heads = [git('rev-parse', 'HEAD'), prHeadOfMerge()].filter(Boolean);
  const commits = new Set(lines(git('rev-list', 'HEAD', '^origin/master')));
  const held = prs.filter((pr) => commits.has(pr.headRefOid));
  // A push of `a:b` matches no name and no head: the held PR that already lists every new file is this one.
  const pushed = held.filter((pr) => mine.every((path) => prPaths(pr).includes(path)));
  const own =
    prs.find((pr) => branch && pr.headRefName === branch) ??
    prs.find((pr) => heads.includes(pr.headRefOid)) ??
    pushed.sort((a, b) => b.number - a.number)[0];
  return { own: own?.number ?? null, below: held.map((pr) => pr.number) };
}

function listOpenPrs() {
  const json = execFileSync(
    GH,
    ['pr', 'list', '--state', 'open', '--limit', '200', '--json', 'number,headRefName,headRefOid,files'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 },
  );
  return JSON.parse(json);
}

// GitHub's pull_request checkout is a detached merge commit: parent 1 is master, parent 2 the PR head.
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
  const mine = addedMigrations();
  if (mine.length === 0) stop('check-migration-clash: no new migration');

  let prs;
  try {
    prs = listOpenPrs();
  } catch (err) {
    stop(`${SKIP_PREFIX} ${ghSkipReason(err)}`);
  }
  const branch = git('branch', '--show-current');
  const { own, below } = ownPrs(prs, branch, mine);
  if (own == null && !branch) stop(`${SKIP_PREFIX} detached HEAD with no matching PR`);

  const onMaster = lines(git('ls-tree', '-r', '--name-only', 'origin/master', '--', `${MIGRATIONS_DIR}/`));
  const { clashes, nextFree } = findClashes({ mine, onMaster, prs, own, below });
  if (clashes.length === 0) stop('check-migration-clash: no clash with master or an older open PR. OK.');
  console.error('');
  console.error('MIGRATION CLASH: a migration version you add is already taken.');
  clashes.forEach(({ file, owner }, i) => console.error(`  ${file} is also in ${owner}: renumber to v${nextFree + i}`));
  console.error(
    'Fix: rename the file, its `version`, its entry in src/db/migrations/index.ts and CURRENT_SCHEMA_VERSION in ' +
      'src/db/migrations/current.ts, then merge master again.',
  );
  console.error('');
  process.exit(1);
}

if (isMainModule(import.meta.url)) main();
