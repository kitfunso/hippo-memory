// `hippo watch` and `hippo learn`: take lessons from a watched command and from git history.

import * as os from 'node:os';
import * as path from 'node:path';
import { isInitialized } from '../../host/project-identity.js';
import { RejectedValueError } from '../../base/errors/api-errors.js';
import { expandHome } from '../../base/util/agent-homes.js';
import { DEFAULT_LEARN_DAYS, truncateCodePointSafe } from '../../base/util/limits.js';
import { plural } from '../../base/util/format.js';
import type { FailedChecksRepo } from './failed-checks.js';
import { runWatched } from './run-watched.js';
import { rememberFailedCommand } from '../../api/memories/remember-local.js';
import { cliApiContext, cliConfig } from './api-context.js';
import { printError } from './output.js';
import { requireInit, learnFromRepo, type LearnFromRepoOptions } from './shared.js';
import { type CommandContext, boolFlag, numberFlag, stringFlagOrExit } from './flag-values.js';
import { CliExit, fail } from './exit.js';

const OUTPUT_PREVIEW_CHARS = 80;

const WATCH_USAGE = 'Usage: hippo watch -- <command> [args...]';

/** The argv to run, which no shell parses. */
function watchedCommand(args: readonly string[]): string[] {
  if (args.length === 0) {
    fail(WATCH_USAGE);
  }
  // A quoted 1.x command line would now run as one program name, so it is refused rather than
  // guessed at.
  if (args.length === 1 && /\s/.test(args[0]!)) {
    fail(`hippo watch: "${args[0]}" is one argument with spaces. Use \`hippo watch -- cmd args\`.`);
  }
  return [...args];
}

export async function handleWatch({ hippoRoot, tenantId, args }: CommandContext): Promise<void> {
  const argv = watchedCommand(args);
  const command = argv.join(' ');
  const { exitCode, output } = await runWatched(argv);

  if (exitCode === 0) {
    // Success: no noise
    return;
  }

  if (!isInitialized(hippoRoot)) {
    printError('Command failed but .hippo not initialized. Run `hippo init` to enable auto-learn.');
    throw new CliExit(exitCode);
  }

  // A rejection-guard refusal of a failed command's output must not crash the watcher: skip with
  // the message below and still exit with the wrapped command's real exit code.
  try {
    const failed = { command, exitCode, stderr: output };
    await rememberFailedCommand(cliApiContext(hippoRoot, tenantId), failed);

    // A Node crash ends with its version, so the last line that tells an error goes first.
    const lines = output.trim().split('\n').reverse();
    const told = lines.find((line) => /^(?!\s+at ).*error/i.test(line)) ?? lines[0];
    const preview = truncateCodePointSafe(told.trim(), OUTPUT_PREVIEW_CHARS);
    printError(`\nHippo learned from failure: "${preview}"`);
  } catch (err) {
    if (err instanceof RejectedValueError) {
      printError(
        `\nHippo: this failure matches a rejected value (${err.reason ?? 'no reason given'}); not stored.`,
      );
    } else {
      throw err;
    }
  }

  throw new CliExit(exitCode);
}

export async function handleLearn({ hippoRoot, tenantId, flags }: CommandContext): Promise<void> {
  requireInit(hippoRoot);

  if (!boolFlag(flags, 'git')) {
    fail('Usage: hippo learn --git [--days <n>] [--repos <paths>]');
  }

  const days = numberFlag(flags, 'days') ?? DEFAULT_LEARN_DAYS;

  console.log(`Scanning git log for the last ${days} days...`);

  // An empty list must not fall back to the repo of this folder.
  const reposFlag = stringFlagOrExit(flags, 'repos');
  if (reposFlag !== undefined) {
    await learnFromRepos(reposFlag, { hippoRoot, tenantId, days });
  } else {
    const { added, skipped } = await learnFromRepo({
      hippoRoot,
      tenantId,
      repoPath: process.cwd(),
      days,
    });
    console.log(`Git learn complete: ${added} new lessons added, ${skipped} duplicates skipped.`);
    await learnFromChecks({ hippoRoot, tenantId, repoPath: process.cwd(), days });
  }
}

/** With `failedChecks` switched on, also the branch's failed checks; off, nothing is loaded. */
async function learnFromChecks(repo: FailedChecksRepo, label?: string): Promise<void> {
  // The command's own reader, so a bad config value is not warned about twice.
  if (!cliConfig(repo.hippoRoot).failedChecks.enabled) return;
  const { saveFailedChecks } = await import('./failed-checks.js');
  const saved = await saveFailedChecks(repo);
  const prefix = label ? `[${label}] ` : '';
  if (saved > 0) console.log(`${prefix}${plural(saved, 'failed check')} saved`);
}

/** `--repos a,b`: learns each repo under its folder name, then prints the totals. */
async function learnFromRepos(
  reposFlag: string,
  base: Omit<LearnFromRepoOptions, 'repoPath' | 'label'>,
): Promise<void> {
  const repos = reposFlag
    .split(',')
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => expandHome(r, os.homedir()));
  let totalAdded = 0;
  let totalSkipped = 0;

  for (const repo of repos) {
    const label = path.basename(repo);
    const { added, skipped } = await learnFromRepo({ ...base, repoPath: repo, label });
    await learnFromChecks({ ...base, repoPath: repo }, label);
    totalAdded += added;
    totalSkipped += skipped;
  }

  console.log(
    `Git learn complete: ${totalAdded} new lessons added, ` +
      `${totalSkipped} duplicates skipped across ${repos.length} repos.`,
  );
}
