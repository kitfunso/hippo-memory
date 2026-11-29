// A handoff's git evidence, read with no store, so a hook with no store can send it with the
// session's end.
import type { HandoffEvidence } from '../../base/session/handoff.js';
import { errorCode, errorFields, errorMessage, log } from '../../base/util/log.js';
import { processGit } from '../../infra/git-runner.js';

const DEFAULT_TIMEOUT_MS = 2000;

// git's exit status for a fatal error, which is what a cwd outside any repository (or a repo with
// no commit) gives.
const GIT_FATAL_STATUS = 128;

/** git's stdout, or null when it has none to give; only a failure other than "not a repository"
 * is logged, once. */
function gitOutput(args: readonly string[], cwd: string, timeoutMs: number): string | null {
  const run = processGit.run(args, { cwd, timeoutMs, stderr: 'drop' });
  if (run.ok) return run.stdout;
  if (run.status !== GIT_FATAL_STATUS) {
    const message = `git ${args.join(' ')} failed (${errorCode(run.error) || 'no code'}): ${errorMessage(run.error)}`;
    log.warnThenSample(`handoff-evidence:git ${args[0]}`, message, errorFields(run.error));
  }
  return null;
}

// Best-effort git state; a missing git, non-repo cwd, or a call past timeoutMs (each call, default
// 2 s) yields null fields rather than throw, so a hook with a hard deadline can cap a slow repo.
export function collectHandoffEvidence(
  cwd: string,
  testStatus: HandoffEvidence['testStatus'],
  options: { timeoutMs?: number } = {},
): HandoffEvidence {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const gitRef = gitOutput(['rev-parse', 'HEAD'], cwd, timeoutMs)?.trim() || null;
  const status = gitOutput(['status', '--porcelain'], cwd, timeoutMs);
  return { gitRef, dirtyTree: status === null ? null : status.trim().length > 0, testStatus };
}
