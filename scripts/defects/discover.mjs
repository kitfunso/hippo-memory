#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from '../lib/is-main-module.mjs';

export const FROZEN_COMMIT = '43b8f694f';
export const ISSUE_SNAPSHOT = 'scripts/defects/frozen-issues.json';
const ISSUE_REPO = 'kitfunso/hippo-memory';

export const SHIPPED_PATHS = [
  'src',
  'bin',
  'ui',
  'extensions',
  'python',
  'website',
  'openclaw.plugin.json',
  '.github',
  'scripts',
  'tools',
  'package.json',
];

export const FIX_WORDS = '\\b(fix|fixes|fixed|bug|regression|crash)\\b';

const HEADING = /^(#{1,6})\s/;
const BULLET = /^\s*[-*] /;

export function bulletsUnder(markdown, names) {
  const wanted = new RegExp(`^#{2,6}\\s*(${names.join('|')})\\b`);
  let open = 0;
  let count = 0;
  for (const line of markdown.split('\n')) {
    const level = HEADING.exec(line)?.[1].length;
    // A deeper heading is a group inside the open section, not the end of it.
    if (level !== undefined) {
      if (open === 0 || level <= open) open = wanted.test(line) ? level : 0;
    } else if (open > 0 && BULLET.test(line)) count++;
  }
  return count;
}

function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

function fragmentBullets(root, commit) {
  const files = git(root, ['ls-tree', '-r', '--name-only', commit, 'changelog.d/'])
    .split('\n')
    .filter((file) => file.endsWith('.md') && !file.endsWith('README.md'));
  let count = 0;
  for (const file of files) count += bulletsUnder(git(root, ['show', `${commit}:${file}`]), ['Fixed', 'Security']);
  return count;
}

function fixCommits(root, commit) {
  const hashes = git(root, ['log', '-E', '-i', `--grep=${FIX_WORDS}`, '--format=%H', commit, '--', ...SHIPPED_PATHS]);
  return hashes.split('\n').filter(Boolean).length;
}

function liveIssueCount(root) {
  const args = ['issue', 'list', '--repo', ISSUE_REPO, '--state', 'all', '--limit', '5000', '--json', 'number'];
  const out = execFileSync('gh', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out).length;
}

function fullId(root, revision) {
  return git(root, ['rev-parse', '--verify', `${revision}^{commit}`]).trim();
}

function frozenIssueCount(root, commit) {
  const snapshot = JSON.parse(readFileSync(join(root, ISSUE_SNAPSHOT), 'utf8'));
  return fullId(root, snapshot.commit) === fullId(root, commit) ? snapshot.ids.length : null;
}

export function discover(root, { commit = FROZEN_COMMIT, live = false } = {}) {
  const changelog = git(root, ['show', `${commit}:CHANGELOG.md`]);
  return {
    commit,
    fixed: bulletsUnder(changelog, ['Fixed']),
    security: bulletsUnder(changelog, ['Security']),
    fragments: fragmentBullets(root, commit),
    commits: fixCommits(root, commit),
    issues: frozenIssueCount(root, commit),
    liveIssues: live ? liveIssueCount(root) : null,
  };
}

const ROWS = [
  ['fixed', 'CHANGELOG bullets under Fixed'],
  ['security', 'CHANGELOG bullets under Security'],
  ['fragments', 'changelog.d bullets under Fixed or Security'],
  ['commits', 'commits matching the fix words on shipped paths'],
  ['issues', 'GitHub issues at the frozen commit (checked-in snapshot)'],
];

export function formatCounts(counts) {
  const lines = [`frozen searches at ${counts.commit}`];
  for (const [key, label] of ROWS) lines.push(`${String(counts[key] ?? 'skipped').padStart(6)}  ${label}`);
  if (counts.liveIssues !== null) {
    lines.push(`${String(counts.liveIssues).padStart(6)}  live GitHub issues now (not frozen)`);
  }
  return lines.join('\n');
}

function parseArgs(argv) {
  const opts = { json: false, live: false, commit: FROZEN_COMMIT };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') opts.json = true;
    else if (argv[i] === '--live') opts.live = true;
    else if (argv[i] === '--commit' && argv[i + 1]) opts.commit = argv[++i];
    else throw new Error(`unknown argument ${argv[i]}; use --json, --live or --commit <sha>`);
  }
  return opts;
}

if (isMainModule(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const counts = discover(fileURLToPath(new URL('../../', import.meta.url)), opts);
    console.log(opts.json ? JSON.stringify(counts) : formatCounts(counts));
  } catch (err) {
    console.error(`discover failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
  }
}
