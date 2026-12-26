import type { GitRunner } from '../../base/ports/git.js';
import { errorFields, log } from '../../base/util/log.js';
import { GIT_PROMPT_TIMEOUT_MS } from '../../base/util/time.js';

const MAX_DIFF_TERMS = 10;

const SKIPPED_PATH_TERMS = ['src', 'dist', 'test', 'tests', 'node_modules', 'index'];

// stderr is dropped because git's warnings (line-ending notices, for one) would otherwise become
// query terms.
const GIT_READ = { timeoutMs: GIT_PROMPT_TIMEOUT_MS, stderr: 'drop' } as const;

function noQuery(error: Error): string {
  // Not a git repo, git missing or a timeout: no query, so the caller lists by strength.
  log.debug('auto context: no git-derived query', errorFields(error));
  return '';
}

function diffTerms(diff: string): string[] {
  const terms = diff
    .split('\n')
    .map((f) => f.replace(/\.[^./\\]+$/, ''))
    .flatMap((f) => f.replace(/[/\\.]/g, ' ').split(/\s+/))
    .filter((t) => t.length > 2 && !SKIPPED_PATH_TERMS.includes(t));
  // Each term once, or three files of one deep folder take every place.
  return [...new Set(terms)].slice(0, MAX_DIFF_TERMS);
}

export function autoDetectContext(git: GitRunner, cwd?: string): string {
  const read = cwd === undefined ? GIT_READ : { ...GIT_READ, cwd };
  // By default git quotes a non-ASCII name and writes its bytes as octal codes.
  const diff = git.run(['-c', 'core.quotepath=off', 'diff', '--name-only', 'HEAD'], read);
  if (!diff.ok) return noQuery(diff.error);
  const terms = diffTerms(diff.stdout.trim());
  if (terms.length > 0) return terms.join(' ');

  const branch = git.run(['branch', '--show-current'], read);
  if (!branch.ok) return noQuery(branch.error);
  const name = branch.stdout.trim();
  return name && name !== 'main' && name !== 'master' ? name.replace(/[-_/]/g, ' ') : '';
}
