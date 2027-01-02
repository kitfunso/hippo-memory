// The failed checks of the branch `hippo learn --git` stands on: which runs are read, and once each.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { rememberFailedCommand } from '../../api/memories/remember-local.js';
import { RejectedValueError } from '../../base/errors/api-errors.js';
import { errorCode, errorFields, errorMessage, log } from '../../base/util/log.js';
import {
  exitCodeOf,
  logIsGone,
  parseReadRuns,
  parseRunList,
  plainCheckLog,
  runListArgs,
  type CheckRun,
  type ReadRun,
} from '../../domain/learn/failed-checks.js';
import { writeFileAtomic } from '../../host/atomic-write.js';
import { isSharedStore } from '../../host/config-file.js';
import { takeFileLock } from '../../host/file-lock.js';
import { ensureKeyGitignored } from '../../host/key-gitignore.js';
import { isGlobalStoreRoot } from '../../host/project-identity.js';
import { processGh } from '../../infra/gh-runner.js';
import { cliApiContext, cliMachine } from './api-context.js';

/** One limit for every gh and git call of a repo, so a slow network ends the step. */
const BUDGET_MS = 20_000;
const RUNS_AT_ONCE = 5;
const KEPT_RUNS = 500;
const COMMITS_LOOKED_AT = 1000;

export interface FailedChecksRepo {
  readonly hippoRoot: string;
  readonly tenantId: string;
  readonly repoPath: string;
  readonly days: number;
}

interface Step extends FailedChecksRepo {
  /** Milliseconds left of the budget; 0 or less ends the step. */
  left(): number;
  git(args: readonly string[]): string | null;
}

function stepFor(repo: FailedChecksRepo): Step {
  const ends = Date.now() + BUDGET_MS;
  const runner = cliMachine().git;
  const left = (): number => ends - Date.now();
  return {
    ...repo,
    left,
    git(args) {
      if (left() <= 0) return null;
      const run = runner.run(args, { cwd: repo.repoPath, timeoutMs: left(), stderr: 'drop' });
      return run.ok ? run.stdout.trim() : null;
    },
  };
}

function gh(step: Step, args: readonly string[]): ReturnType<typeof processGh.run> {
  const timeoutMs = step.left();
  if (timeoutMs <= 0) return { ok: false, error: 'out of time' };
  return processGh.run(args, { cwd: step.repoPath, timeoutMs });
}

function listRuns(step: Step, branch: string): CheckRun[] {
  const listed = gh(step, runListArgs(branch));
  const since = Date.now() - step.days * 86_400_000;
  const runs = listed.ok ? parseRunList(listed.stdout, since) : null;
  if (!runs) {
    const why = listed.ok ? 'gh printed no run list' : listed.error;
    log.debug(`failed checks not read: ${why}`);
  }
  return runs ?? [];
}

/** The runs read before; null when the file is there and cannot be read as one. */
function readRuns(file: string): ReadRun[] | null {
  try {
    return parseReadRuns(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return [];
    throw err;
  }
}

/** Whether the run's commit is the user's own work: in HEAD's history, and for a pull request on
 * HEAD's own line, since a fork that was merged in sits beside it. */
function ownCommit(step: Step): (run: CheckRun) => boolean {
  let line: Set<string> | undefined;
  return ({ sha, event }) => {
    if (event !== 'pull_request') {
      return step.git(['merge-base', '--is-ancestor', sha, 'HEAD']) !== null;
    }
    const ownLine = ['rev-list', '--first-parent', `--max-count=${COMMITS_LOOKED_AT}`, 'HEAD'];
    line ??= new Set(step.git(ownLine)?.split('\n'));
    return line.has(sha);
  };
}

/** The global store holds many projects, so the note names the repo's; a project store needs none. */
function projectOf({ hippoRoot, repoPath }: Step): string | undefined {
  return isGlobalStoreRoot(hippoRoot)
    ? cliMachine().globalOrigin(repoPath) || undefined
    : undefined;
}

/** True when a note was stored; a save that fails is not tried again. */
async function saveRun(step: Step, run: CheckRun, plain: string): Promise<boolean> {
  try {
    const failed = { command: run.workflow, exitCode: exitCodeOf(plain), stderr: plain };
    const ctx = cliApiContext(step.hippoRoot, step.tenantId);
    return (await rememberFailedCommand(ctx, failed, projectOf(step))).status === 'stored';
  } catch (err) {
    if (!(err instanceof RejectedValueError)) {
      log.warn(`failed check ${run.id} not saved: ${errorMessage(err)}`, errorFields(err));
    }
    return false;
  }
}

/** Reads at most RUNS_AT_ONCE unread logs. A run is written down before its note, so no failure
 * later on can save it twice. */
async function readUnread(step: Step, runs: readonly CheckRun[], file: string): Promise<number> {
  const read = readRuns(file);
  if (!read) {
    log.warn(
      `failed checks not read: ${file} is not hippo's list of runs; delete it to start again`,
    );
    return 0;
  }
  const note = (entry: ReadRun): void => {
    read.push(entry);
    writeFileAtomic(file, JSON.stringify({ runs: read.slice(-KEPT_RUNS) }));
  };
  const own = ownCommit(step);
  let tried = 0;
  let stored = 0;
  for (const run of runs) {
    if (tried === RUNS_AT_ONCE || step.left() <= 0) break;
    if (read.some((entry) => entry.id === run.id) || !own(run)) continue;
    const saved = `${run.sha} ${run.workflow}`;
    if (read.some((entry) => entry.saved === saved)) {
      note({ id: run.id });
      continue;
    }
    tried++;
    const view = gh(step, ['run', 'view', String(run.id), '--log-failed']);
    if (!view.ok) {
      if (logIsGone(view.error)) note({ id: run.id });
      else log.debug(`failed check ${run.id} not read: ${view.error}`);
      continue;
    }
    const plain = plainCheckLog(view.stdout);
    note(plain ? { id: run.id, saved } : { id: run.id });
    if (plain && (await saveRun(step, run, plain))) stored++;
  }
  return stored;
}

async function readChecks(repo: FailedChecksRepo): Promise<number> {
  // A shared store learns no commits, and its notes reach other people.
  if (isSharedStore(repo.hippoRoot)) return 0;
  const step = stepFor(repo);
  const branch = step.git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!branch) return 0;
  const runs = listRuns(step, branch);
  if (runs.length === 0) return 0;
  ensureKeyGitignored(repo.hippoRoot, 'checks-read.*');
  const take = takeFileLock(path.join(repo.hippoRoot, 'checks-read.lock.db'));
  if (take.kind !== 'taken') {
    log.debug(`failed checks not read: the lock is ${take.kind}`);
    return 0;
  }
  try {
    return await readUnread(step, runs, path.join(repo.hippoRoot, 'checks-read.json'));
  } finally {
    take.lock.release();
  }
}

/** Saves the failed checks of the repo's current branch and answers how many; never fails `learn`. */
export async function saveFailedChecks(repo: FailedChecksRepo): Promise<number> {
  try {
    return await readChecks(repo);
  } catch (err) {
    log.warn(`failed checks not read: ${errorMessage(err)}`, errorFields(err));
    return 0;
  }
}
