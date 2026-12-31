#!/usr/bin/env node
// Guards on the lines a change adds: nothing commercial-only in the MIT repo, and no path into a person's home folder.
// The commercial list is in README "Open source and commercial"; the override is a line `open-core: reviewed`.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homePaths } from '../lib/home-paths.mjs';
import { isMainModule } from '../lib/is-main-module.mjs';

export const SCOPED_DIRS = ['src', 'extensions', 'integrations', 'ui', 'python'];
// Lockfile hashes are random base64 and hit `sso` by chance.
const EXCLUDES = [':(exclude,glob)**/package-lock.json', ':(exclude,glob)**/*.lock'];
export const OVERRIDE_RE = /^\s*open-core:\s*reviewed\s*$/im;
const TERM_RE =
  /saml|scim|siem|oidc[-_ ]?login|(?:^|[^a-z])sso(?:[^a-z]|$)|licen[cs]e[-_ ]?keys?|admin[-_ ]?view|(?:^|[^a-z])pilot[-_ ]?report|v1\/hooks/;
const MARKER_RE = /\/\/\s*commercial\b/i;

// Splits acronym runs and camelCase so `APIPilotReport`, `ssoLogin` and `adminView` match while `processor` does not.
const normalise = (s) =>
  s
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();

export function matchesCommercial(text) {
  return TERM_RE.test(normalise(text)) || MARKER_RE.test(text);
}

const excerpt = (text) => text.trim().slice(0, 120);

/** Scans a unified diff (`git diff -U0`) for added paths and lines that `matches` refuses. */
export function findViolations(diff, matches = matchesCommercial, show = excerpt) {
  const hits = [];
  let file = null;
  // A file header ends at the first @@; after that, a line that starts with +++ is the file's own text.
  let inHunk = false;
  for (const raw of diff.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('@@')) inHunk = true;
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      // git quotes a name that holds a quote or a control character; such a file is still read.
      file = line.match(/^diff --git a\/.* b\/(.+)$/)?.[1] ?? line;
      if (matches(file)) hits.push(`${file}: path`);
    } else if (inHunk && line.startsWith('+') && matches(line.slice(1))) {
      hits.push(`${file}: ${show(line.slice(1))}`);
    }
  }
  return hits;
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

function resolveBase(argv, event) {
  const i = argv.indexOf('--base');
  if (i >= 0) return argv[i + 1];
  if (event?.pull_request) return git('merge-base', 'HEAD', event.pull_request.base.sha).trim();
  if (process.env.GITHUB_EVENT_NAME === 'push') return 'HEAD~1';
  return git('merge-base', 'HEAD', 'origin/master').trim();
}

// The whole repo, unlike the guard below, and with no override: a published name cannot be taken back.
function checkHomePaths(base) {
  const flags = ['-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--text', '--diff-filter=d'];
  const prefixes = ['--src-prefix=a/', '--dst-prefix=b/'];
  const diff = git('-c', 'core.quotePath=false', 'diff', ...flags, ...prefixes, base, 'HEAD');
  // Without its NUL bytes a UTF-16 file reads as plain text.
  const hits = findViolations(
    diff.replaceAll('\0', ''),
    (text) => homePaths(text).length > 0,
    (text) => homePaths(text).join(' '),
  );
  if (hits.length === 0) return;
  console.error('check-open-core: this change adds a path into a home folder, which publishes an account name:');
  for (const h of hits) console.error(`  ${h}`);
  console.error('Write ~/... or a made-up name such as you, me or user (all in scripts/lib/home-paths.mjs).');
  process.exitCode = 1;
}

function main() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const event = eventPath ? JSON.parse(readFileSync(eventPath, 'utf8')) : null;
  const base = resolveBase(process.argv, event);
  checkHomePaths(base);
  const diff = git('diff', '-U0', '--no-color', '--diff-filter=AMR', base, 'HEAD', '--', ...SCOPED_DIRS, ...EXCLUDES);
  const hits = findViolations(diff);
  if (hits.length === 0) return console.log(`check-open-core: no commercial-only code against ${base}`);
  const notes = `${event?.pull_request?.body ?? ''}\n${git('log', '--format=%B', `${base}..HEAD`)}`;
  if (OVERRIDE_RE.test(notes)) {
    return console.log(`check-open-core: ${hits.length} match(es) cleared by "open-core: reviewed"`);
  }
  console.error('check-open-core: this change adds what looks like commercial-only code (see CONTRIBUTING.md):');
  for (const h of hits) console.error(`  ${h}`);
  console.error('If it is core, add a line "open-core: reviewed" to the PR body or a commit message.');
  process.exit(1);
}

if (isMainModule(import.meta.url)) main();
