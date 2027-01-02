// The rule checks' half of the Stop hook: which checks a turn's session has, what of the turn's
// work they see, and the question of the first that matches.
import * as path from 'node:path';
import type { GuardEvent } from '../../../base/guards/guard-log.js';
import { runChecks, type CheckOutcome } from '../../../base/guards/check-runner.js';
import type { CheckForm, ConditionKind } from '../../../base/guards/check-form.js';
import type { TurnFile, TurnWork } from '../../../base/guards/turn-work.js';
import { claudeConfigDir } from '../../../base/util/agent-homes.js';
import { envClaudeProjectDir } from '../../../base/util/env.js';
import { inGlobalStore, sharedId } from '../../../base/scope/project-identity.js';
import type { RuleCheck } from '../../../domain/rule-page/checks.js';
import { linesFor } from '../../../domain/rule-page/page.js';
import { processHomes } from '../../../host/agent-homes.js';
import { getHippoRoot } from '../../../host/project-identity.js';
import { realpathOfNearest } from '../../../host/real-path.js';
import { processGit } from '../../../infra/git-runner.js';
import { gitFolderAbove, repoWork, type Turn } from '../../capture/turn-reader.js';
import { cliMachine } from '../api-context.js';
import { runnableChecks } from '../checks-live.js';
import { cliGlobalRoot } from '../cli-global.js';
import { checkQuestionText } from '../guard-text.js';
import { shownPage } from '../session-rules.js';

const REPO_KINDS: readonly ConditionKind[] = ['title', 'commits', 'lines', 'file'];

export interface CheckedStop {
  readonly tenantId: string;
  readonly session: string;
  readonly cwd: string | undefined;
  readonly turn: Turn;
  readonly events: readonly GuardEvent[];
  /** The agent's last message, as the checks read it. */
  readonly reply: string;
}

/** The checks of this session's project that may ask in this turn, in page order. */
function checksToRun(stop: CheckedStop, folder: string): RuleCheck[] {
  const file = shownPage(stop.tenantId, getHippoRoot(folder));
  if (file?.kind !== 'page') return [];
  const project = inGlobalStore(cliMachine().projectIdentity(folder));
  const checks = runnableChecks(cliGlobalRoot(), stop.events, (page) => linesFor(page, project));
  const start = Date.parse(stop.turn.start);
  const { session, turn } = stop;
  const askedNow = (id: string): boolean =>
    stop.events.some(
      (e) => e.kind === 'asked' && e.guard === id && e.session === session && e.turn === turn.start,
    );
  return checks.filter((check) => Date.parse(check.since) <= start && !askedNow(check.id));
}

const kindsOf = (form: CheckForm): ConditionKind[] => [
  ...form.in,
  ...[...(form.when ?? []), ...(form.unless ?? [])].flatMap((condition) => condition.in),
];

/** True when a check reads files or commits, which takes git to know. */
const needsRepo = (checks: readonly RuleCheck[]): boolean =>
  checks.some((check) =>
    check.forms.some((form) => kindsOf(form).some((kind) => REPO_KINDS.includes(kind))),
  );

const under = (top: string, file: string): boolean => {
  const way = path.relative(top, file);
  return way !== '' && way !== '..' && !way.startsWith(`..${path.sep}`) && !path.isAbsolute(way);
};

/** Where a file or a repo stands to the session's project: its path from the top, else undefined. */
function inProject(folder: string) {
  const machine = cliMachine();
  const own = machine.projectIdentity(folder);
  const root = realpathOfNearest(own.name === '' ? folder : own.root);
  const repoTop = realpathOfNearest(gitFolderAbove(folder) ?? root);
  const { home, env } = processHomes();
  const realHome = realpathOfNearest(home);
  // A repo of the home folder (dotfiles) is no project.
  const top = repoTop === realHome || under(repoTop, realHome) ? root : repoTop;
  const config = realpathOfNearest(claudeConfigDir(home, env));
  // A linked worktree of the session's project can lie anywhere on the disk.
  const sameProject = (repo: string): boolean =>
    own.name !== '' && sharedId(machine.projectIdentity(repo)) === sharedId(own);
  return {
    repo: (repo: string): boolean => sameProject(repo) || under(top, repo) || repo === top,
    file: (file: TurnFile): TurnFile[] => {
      const real = realpathOfNearest(file.path);
      if (under(config, real) && !under(config, top)) return [];
      const repo = gitFolderAbove(path.dirname(real));
      const from = repo !== undefined && sameProject(repo) ? repo : under(top, real) ? top : null;
      if (from === null) return [];
      return [{ ...file, path: path.relative(from, real).replaceAll('\\', '/') }];
    },
  };
}

/** The work a check may see. Git is asked only when a check reads files or commits. */
async function projectWork(
  stop: CheckedStop,
  folder: string,
  checks: readonly RuleCheck[],
): Promise<TurnWork> {
  const { user, commands } = stop.turn.work;
  if (!needsRepo(checks)) return { user, files: [], commands, commits: [], reply: stop.reply };
  const { work, commitRepos } = await repoWork(stop.turn, processGit);
  const project = inProject(folder);
  return {
    user,
    files: work.files.flatMap(project.file),
    commands,
    commits: work.commits.filter((_, i) => project.repo(realpathOfNearest(commitRepos[i]!))),
    reply: stop.reply,
  };
}

/** The events a run adds beside the question: each failed check once a turn, and a cut turn. */
function faults(
  stop: CheckedStop,
  checks: readonly RuleCheck[],
  outcomes: readonly CheckOutcome[],
): Pick<GuardEvent, 'guard' | 'kind'>[] {
  const { session, turn } = stop;
  const logged = (id: string): boolean =>
    stop.events.some(
      (e) =>
        e.kind === 'failed' && e.guard === id && e.session === session && e.turn === turn.start,
    );
  const failed = checks.flatMap((check, i) =>
    outcomes[i]?.kind === 'failed' && !logged(check.id)
      ? [{ guard: check.id, kind: 'failed' as const }]
      : [],
  );
  const cut = outcomes.some((o) => o.kind === 'not-run');
  return cut ? [...failed, { guard: '', kind: 'unread' }] : failed;
}

export interface CheckRun {
  /** The id and the question of the first check that matched. */
  readonly ask?: { readonly id: string; readonly reason: string };
  readonly faults: readonly Pick<GuardEvent, 'guard' | 'kind'>[];
}

export async function runTurnChecks(stop: CheckedStop): Promise<CheckRun> {
  const folder = envClaudeProjectDir() ?? stop.cwd;
  if (folder === undefined) return { faults: [] };
  const checks = checksToRun(stop, folder);
  if (checks.length === 0) return { faults: [] };
  const outcomes = runChecks(checks, await projectWork(stop, folder, checks));
  const logged = faults(stop, checks, outcomes);
  for (const [i, outcome] of outcomes.entries()) {
    if (outcome.kind !== 'hit') continue;
    const { id, rule, words } = checks[i]!;
    const { text, file } = outcome.hit;
    const found = file === undefined ? text : `${text} (in ${file})`;
    return { ask: { id, reason: checkQuestionText(rule, words, found) }, faults: logged };
  }
  return { faults: logged };
}
