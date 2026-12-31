// The `hippo sleep` verb; main() loads it lazily, since most invocations never sleep.

import * as path from 'node:path';
import * as fs from 'node:fs';
import { isGitRepo } from '../../base/ports/git.js';
import { processGit } from '../../infra/git-runner.js';
import { importForStore } from '../../api/agent-memories.js';
import { cliGlobalRoot, dropOldUndos } from './cli-global.js';
import { replayCompactions } from '../capture/compaction-record.js';
import type { Log } from '../../infra/spool-files.js';
import { pruneSessionFiles } from '../capture/session-worker.js';
import { envSessionHook, noModelLine } from '../../base/util/env.js';
import * as api from '../../api/index.js';
import { cliConfig, cliApiContext, cliStore, cliSyncOptions, cliMachine } from './api-context.js';
import { saveVectorGraphFile } from '../open-store.js';
import { sleepResultLines } from './sleep-render.js';
import { sleepWasRefused } from '../../api/sleep/one-sleep.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { teeStdStreams } from '../../host/stream-tee.js';
import { type CliFlags, boolFlag, stringFlag, type CommandContext } from './flag-values.js';
import {
  requireInit,
  learnFromRepo,
  runChurnStaleForRepo,
  skipLearnOnSharedStore,
} from './shared.js';
import { printAgentImport } from './print.js';
import { globalFlagOf, repairQualityOnce } from './quality-repair-once.js';
import { printError } from './output.js';
import { plural } from '../../base/util/format.js';
import { PRIVATE_DIR } from '../../host/private-dir.js';
import { lastSleepAt } from '../../api/status.js';
import { DAY_MS } from '../../base/util/time.js';

const MAX_LEARN_DAYS = 30;

/** Runs `hippo sleep`; `--global` sleeps the global store instead of the folder's. */
export async function handleSleep({
  hippoRoot,
  tenantId,
  args,
  flags,
}: CommandContext): Promise<void> {
  const root = boolFlag(flags, 'global') ? cliGlobalRoot() : hippoRoot;
  // An older session-end hook runs this verb with a log file, and an agent's extension with the flag.
  const byHook = stringFlag(flags, 'log-file') !== undefined || envSessionHook();
  await sleepStore({ hippoRoot: root, tenantId, args, flags }, { rewriteFile: !byHook });
}

/** Sleeps one store; with `--log-file` it also tees its output to that file. True when another
 * sleep held the store's claim, so this one consolidated nothing. */
export async function sleepStore(
  { hippoRoot, tenantId, flags }: CommandContext,
  opts: Pick<api.SleepOptions, 'rewriteFile'> = {},
): Promise<boolean> {
  if (!boolFlag(flags, 'dry-run')) await dropOldUndos();
  // Tee stdout/stderr to a log file when --log-file is set; the SessionEnd hook uses it so the
  // SessionStart hook can re-display the output.
  const logFile = stringFlag(flags, 'log-file') ?? null;
  let restoreStdout: (() => void) | null = null;
  // Only a hook's sleep logs to a file, so a sleep by hand does not load the hooks' module.
  const sleepLog = logFile ? await import('./hook-runtime.js') : null;
  if (logFile && sleepLog) {
    try {
      fs.mkdirSync(path.dirname(logFile), PRIVATE_DIR);
      const started = `[hippo] ${new Date().toISOString()} consolidating memory...`;
      sleepLog.startSleepLog(logFile, started, hippoRoot);
      restoreStdout = teeStdStreams(logFile);
    } catch (err) {
      log.warn(`could not open log file ${logFile}: ${errorMessage(err)}`, errorFields(err));
    }
  }

  try {
    const refused = await runSleepCommand(hippoRoot, tenantId, flags, opts);
    if (logFile && !refused) console.log('[hippo] sleep complete');
    return refused;
  } catch (err) {
    if (sleepLog) printError(sleepLog.sleepFailedLine(hippoRoot, errorMessage(err)));
    throw err;
  } finally {
    if (restoreStdout) restoreStdout();
  }
}

function renderSleepResult(result: api.SleepResult, root: string): void {
  for (const line of sleepResultLines(result, globalFlagOf(root))) console.log(line);
}

/** Fault-isolated: a failed repair warns and runs again next sleep, and never stops the sleep. */
async function repairProjectTagsOnce(hippoRoot: string, tenantId: string): Promise<void> {
  try {
    const r = await api.projectNameRepairOnce(cliApiContext(hippoRoot, tenantId));
    if (r === null) return;
    const parts = [
      r.copies.length > 0 ? `set aside ${r.copies.length} misfiled note imports` : '',
      r.folds.length > 0
        ? `folded ${r.folds.map((f) => `${f.from} into ${f.into}`).join(', ')}`
        : '',
      r.toProject.length + r.setAside.length > 0
        ? `re-tagged ${r.toProject.length + r.setAside.length} merged memories`
        : '',
    ].filter((p) => p !== '');
    console.log(
      `Repaired project tags once after the upgrade: ${parts.join('; ')} (backup: ${r.backup}).`,
    );
  } catch (err) {
    log.warn(
      `project tag repair skipped, retried next sleep: ${errorMessage(err)}`,
      errorFields(err),
    );
  }
}

/** The days since the last sleep and one to spare, since a computer that was off ran none. A lesson
 * the store holds is skipped, so a wide window adds no copy. */
async function learnWindowDays(hippoRoot: string, tenantId: string): Promise<number> {
  const last = await lastSleepAt(cliApiContext(hippoRoot, tenantId));
  // A store that never slept counts from its birth: init read the days before, or was told not to.
  const db = fs.statSync(path.join(hippoRoot, 'hippo.db'));
  const since = last === undefined ? db.birthtimeMs || db.mtimeMs : Date.parse(last);
  const gap = Math.max(0, Date.now() - since);
  return Math.min(MAX_LEARN_DAYS, Math.ceil(gap / DAY_MS) + 1);
}

async function learnBeforeSleep(
  hippoRoot: string,
  tenantId: string,
  flags: CliFlags,
): Promise<void> {
  // Phase 1: Auto-learn from git and every coding agent's own memories (CLI-only, uses
  // process.cwd() / os.homedir()). The CLI runs it here because api.sleep covers Phase 2-6 only.
  const learn = !boolFlag(flags, 'no-learn') && !skipLearnOnSharedStore(hippoRoot);
  if (learn && boolFlag(flags, 'dry-run')) {
    console.log(
      "Dry run: skipped learning from git commits and coding agents' own memories (`hippo import --agents --dry-run` " +
        'previews those).',
    );
  } else if (learn) {
    const config = cliConfig(hippoRoot);
    if (config.autoLearnOnSleep && isGitRepo(processGit, process.cwd())) {
      const { added } = await learnFromRepo({
        hippoRoot,
        tenantId,
        repoPath: process.cwd(),
        days: await learnWindowDays(hippoRoot, tenantId),
      });
      if (added > 0) {
        console.log(`Auto-learned ${added} lessons from git commits since the last sleep.`);
      }
    }

    // Opt-in code-churn staleness, off by default (config.churnStaleness.enabled).
    if (config.churnStaleness.enabled && isGitRepo(processGit, process.cwd())) {
      for (const { root, result } of await runChurnStaleForRepo(hippoRoot, tenantId, false)) {
        if (result.marked > 0) {
          console.log(`Tagged ${result.marked} memories churn-stale in ${root}.`);
        }
        if (result.error) printError(`Churn-staleness check failed for ${root}: ${result.error}`);
      }
    }

    printAgentImport(await importForStore(hippoRoot, cliSyncOptions(tenantId, cliMachine())), '');
  }
}

// With `smallModel.sortPairs` on, says why a sleep sorted no pairs.
function noteUnsortedPairs({ config, infra }: api.Context, dryRun: boolean): void {
  if (!config.smallModel.sortPairs) return;
  if (dryRun) console.log('Dry run: no pairs were sorted by the model.');
  else if (!infra.llm) console.log(noModelLine('smallModel.sortPairs is true', 'pair sorting'));
}

// With `smallModel.closeOldNote` on, says why a sleep could close no old note.
function noteNoClose({ config, infra, reach }: api.Context, dryRun: boolean): void {
  if (!config.smallModel.closeOldNote) return;
  if (reach?.isGlobal) {
    console.log(
      'smallModel.closeOldNote works in project stores only, so no old note was closed here.',
    );
  } else if (dryRun) console.log('Dry run: no old note was closed by the model.');
  else if (config.review.enabled) {
    console.log('review.enabled is true, so the model closed no old note.');
  } else if (!infra.llm) {
    console.log(noModelLine('smallModel.closeOldNote is true', 'closing old notes'));
  }
}

// The next session says what was closed, also after a sleep nobody watched.
async function logClosedNotes(
  { closedOld }: api.SleepResult,
  hippoRoot: string,
  logFile: string | undefined,
): Promise<void> {
  if (!closedOld) return;
  const { appendSessionEndCloseLog, closedNotesText } = await import('./hook-runtime.js');
  const { defaultSleepLogPath } = await import('../hooks-install/json-hooks.js');
  const line = closedNotesText(closedOld.length, hippoRoot);
  appendSessionEndCloseLog(logFile ?? defaultSleepLogPath(), line);
}

/** True when another sleep held the store's claim, so this one consolidated nothing. */
async function runSleepCommand(
  hippoRoot: string,
  tenantId: string,
  flags: CliFlags,
  opts: Pick<api.SleepOptions, 'rewriteFile'>,
): Promise<boolean> {
  requireInit(hippoRoot);

  await learnBeforeSleep(hippoRoot, tenantId, flags);

  // Finishes compactions a killed or busy post-compact hook left; never throws, and a dry run
  // writes nothing.
  if (!boolFlag(flags, 'dry-run')) {
    const warn: Log = (message, fields) => log.warn(`compaction replay: ${message}`, fields);
    const finished = await replayCompactions(
      { root: hippoRoot, store: cliStore(hippoRoot), tenantId },
      warn,
    );
    if (finished > 0) {
      console.log(
        `Finished saving ${plural(finished, 'compaction')} left over from earlier sessions.`,
      );
    }
    pruneSessionFiles(Date.now());
    await repairProjectTagsOnce(hippoRoot, tenantId);
    await repairQualityOnce(hippoRoot, tenantId);
  }

  // Phase 2-6: Pure-storage pipeline (consolidate + dedup + audit + share + ambient).
  const ctx = cliApiContext(hippoRoot, tenantId);
  const result = await api.sleepWholeStore(ctx, {
    ...opts,
    dryRun: boolFlag(flags, 'dry-run'),
    noShare: boolFlag(flags, 'no-share'),
  });
  renderSleepResult(result, hippoRoot);
  await logClosedNotes(result, hippoRoot, stringFlag(flags, 'log-file'));
  const refused = sleepWasRefused(result);
  if (!refused) {
    noteUnsortedPairs(ctx, result.dryRun);
    noteNoClose(ctx, result.dryRun);
  }
  // A store with no `hippo serve` gets its saved vector graph from its sleeps.
  if (!result.dryRun && !refused) {
    await saveVectorGraphFile(hippoRoot, cliGlobalRoot(), {
      maxVectors: ctx.config.vectorGraph.maxVectors,
    });
  }
  return refused;
}
