#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const FROZEN_COMMIT = '43b8f694f';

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

const HEADING = /^#{1,6}\s/;
const BULLET = /^\s*[-*] /;

export function bulletsUnder(markdown, names) {
  const wanted = new RegExp(`^#{2,6}\\s*(${names.join('|')})\\b`);
  let inside = false;
  let count = 0;
  for (const line of markdown.split('\n')) {
    if (HEADING.test(line)) inside = wanted.test(line);
    else if (inside && BULLET.test(line)) count++;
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

function issueCount(root) {
  const out = execFileSync('gh', ['issue', 'list', '--state', 'all', '--limit', '5000', '--json', 'number'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(out).length;
}

export function discover(root, { commit = FROZEN_COMMIT, offline = false } = {}) {
  const changelog = git(root, ['show', `${commit}:CHANGELOG.md`]);
  return {
    commit,
    fixed: bulletsUnder(changelog, ['Fixed']),
    security: bulletsUnder(changelog, ['Security']),
    fragments: fragmentBullets(root, commit),
    commits: fixCommits(root, commit),
    issues: offline ? null : issueCount(root),
  };
}

const ROWS = [
  ['fixed', 'CHANGELOG bullets under Fixed'],
  ['security', 'CHANGELOG bullets under Security'],
  ['fragments', 'changelog.d bullets under Fixed or Security'],
  ['commits', 'commits matching the fix words on shipped paths'],
  ['issues', 'GitHub issues, open and closed'],
];

export function formatCounts(counts) {
  const lines = [`frozen searches at ${counts.commit}`];
  for (const [key, label] of ROWS) lines.push(`${String(counts[key] ?? 'skipped').padStart(6)}  ${label}`);
  return lines.join('\n');
}

function parseArgs(argv) {
  const opts = { json: false, offline: false, commit: FROZEN_COMMIT };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') opts.json = true;
    else if (argv[i] === '--offline') opts.offline = true;
    else if (argv[i] === '--commit' && argv[i + 1]) opts.commit = argv[++i];
    else throw new Error(`unknown argument ${argv[i]}; use --json, --offline or --commit <sha>`);
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const counts = discover(fileURLToPath(new URL('../../', import.meta.url)), opts);
    console.log(opts.json ? JSON.stringify(counts) : formatCounts(counts));
  } catch (err) {
    console.error(`discover failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
}
