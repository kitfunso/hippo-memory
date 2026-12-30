// Verbs that change one memory's standing: outcome, forget, invalidate.

import { framedText, inFrame } from '../../domain/trust/instruction-detect.js';
import { truncateWithEllipsis } from '../../base/util/ellipsize.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { isGitRepo } from '../../base/ports/git.js';
import { processGit } from '../../infra/git-runner.js';
import * as api from '../../api/index.js';
import { printAlsoRemoved } from './also-removed.js';
import { chatCopyLines } from '../render/also-removed.js';
import { archiveRefusal, forgetRefusal, pickWrites } from './memory-writes.js';
import { cliApiContext } from './api-context.js';
import { printError } from './output.js';
import {
  type CliFlags,
  type CommandContext,
  boolFlag,
  flagValueless,
  hasFlag,
  nonEmptyStringFlag,
  repeatedFlag,
  stringFlag,
} from './flag-values.js';
import {
  oneIdArg,
  oneTextArg,
  spokenWords,
  recordKeepsText,
  requireInit,
  runChurnStaleForRepo,
} from './shared.js';
import { errorMessage } from '../../base/util/log.js';
import { CONTENT_PREVIEW_CHARS } from '../../base/util/token-text.js';
import { CliExit, fail } from './exit.js';
import { plural } from '../../base/util/format.js';
import { cliGlobalRoot, dropOldUndos } from './cli-global.js';
import { hostSessionId } from '../../base/util/env.js';

function outcomeIds(flags: CliFlags): string[] {
  if (flagValueless(flags, 'id')) fail('--id requires a value');
  const raw = repeatedFlag(flags, 'id');
  const ids = raw.map((id) => id.trim()).filter(Boolean);
  if (hasFlag(flags, 'id') && (ids.length === 0 || ids.length !== raw.length)) {
    fail('--id requires a value');
  }
  return [...new Set(ids)];
}

/** An id recall printed as [global] sits in the global store, so ids this store lacks go there. */
async function outcomeForIds(
  ctx: ReturnType<typeof cliApiContext>,
  ids: readonly string[],
  good: boolean,
): Promise<number> {
  const here = await api.outcome(ctx, ids, good);
  const rest = ids.filter((id) => !here.appliedIds.includes(id));
  const globalRoot = ctx.reach?.isGlobal === true ? undefined : ctx.reach?.global?.root;
  if (globalRoot === undefined || rest.length === 0) return here.applied;
  const there = await api.outcome(cliApiContext(globalRoot, ctx.tenantId), rest, good);
  return here.applied + there.applied;
}

export async function handleOutcome({
  hippoRoot,
  tenantId,
  args,
  flags,
}: CommandContext): Promise<void> {
  const words = spokenWords(args);
  if (words.length > 0) {
    fail(
      `hippo outcome reads no words, only --id: add ${words.map((id) => `--id ${id}`).join(' ')}. Nothing was changed.`,
    );
  }
  const root = boolFlag(flags, 'global') ? cliGlobalRoot() : hippoRoot;
  requireInit(root);

  const good = boolFlag(flags, 'good');
  const bad = boolFlag(flags, 'bad');

  if (good === bad) {
    fail(good ? 'Specify --good or --bad, not both' : 'Specify --good or --bad');
  }

  const ctx = cliApiContext(root, tenantId);
  const ids = outcomeIds(flags);

  let updated: number;
  if (ids.length > 0) {
    updated = await outcomeForIds(ctx, ids, good);
  } else {
    const r = await api.outcomeForLastRecall(ctx, good, hostSessionId());
    if (r.ids.length === 0) {
      console.log(
        'No recent recall to apply outcome to. Use --id <id> to target a specific memory.',
      );
      return;
    }
    updated = r.applied;
  }

  console.log(
    `Applied ${good ? 'positive' : 'negative'} outcome to ${plural(updated, 'memory', 'memories')}`,
  );
}

const ARCHIVE_REASON_REQUIRED =
  'hippo forget --archive requires --reason "<why>" (recorded on the archive).';

interface PreviewForgetOptions {
  readonly hippoRoot: string;
  readonly tenantId: string;
  readonly id: string;
  readonly archive: boolean;
}

// Refuses exactly where the real run would, with its words, so "Would forget" is a promise, not a
// guess.
async function previewForget({
  hippoRoot,
  tenantId,
  id,
  archive,
}: PreviewForgetOptions): Promise<void> {
  requireInit(hippoRoot);
  const ctx = cliApiContext(hippoRoot, tenantId);
  let entry: MemoryEntry;
  try {
    entry = await api.removalTarget(ctx, id, archive);
  } catch (err) {
    fail(archive ? archiveRefusal(id, errorMessage(err)) : await forgetRefusal(ctx, id, err));
  }
  const snippet = truncateWithEllipsis(entry.content, CONTENT_PREVIEW_CHARS);
  console.log(
    `Would ${archive ? 'archive' : 'forget'} ${id} and what hippo made from it ` +
      `(dry run, nothing changed): "${framedText(entry.tags, snippet)}"`,
  );
  for (const line of chatCopyLines(await api.chatCopiesOf(ctx, entry))) console.log(line);
}

export async function handleForget(command: CommandContext): Promise<void> {
  const { hippoRoot, tenantId, args, flags } = command;
  if (hasFlag(flags, 'person') || hasFlag(flags, 'undo')) {
    const { forgetPersonCommand } = await import('./forget-person.js');
    return forgetPersonCommand(command);
  }
  const stray = ['also', 'keep', 'all'].find((name) => hasFlag(flags, name));
  if (stray) fail(`hippo forget: --${stray} goes only with --person. Nothing was changed.`);
  const id = oneIdArg(args);
  if (!id) {
    fail('Please provide a memory ID.');
  }
  const archive = boolFlag(flags, 'archive');
  const reason = stringFlag(flags, 'reason') ?? '';
  if (archive && !reason) {
    fail(ARCHIVE_REASON_REQUIRED);
  }
  if (boolFlag(flags, 'dry-run')) {
    await previewForget({ hippoRoot, tenantId, id, archive });
    return;
  }
  await dropOldUndos();
  const writes = await pickWrites(hippoRoot, tenantId, { removesNote: true });
  if (archive) {
    const report = await writes.archive(id, reason);
    console.log(`Archived ${id}`);
    printAlsoRemoved(report);
  } else {
    const kept = await recordKeepsText(hippoRoot, tenantId, id);
    const report = await writes.forget(id);
    console.log(`Forgot ${id}`);
    printAlsoRemoved(report);
    if (kept) console.log(kept);
  }
}

async function invalidateChurn(
  hippoRoot: string,
  tenantId: string,
  args: string[],
  flags: CommandContext['flags'],
): Promise<void> {
  if (args[0] || hasFlag(flags, 'id')) {
    printError('Usage: hippo invalidate --churn [--dry-run]');
    fail('--churn takes no pattern or --id.');
  }
  if (!isGitRepo(processGit, process.cwd())) {
    fail('hippo invalidate --churn must run inside a git repository.');
  }
  const churnDryRun = boolFlag(flags, 'dry-run');
  let churnFailed = false;
  for (const { root, result } of await runChurnStaleForRepo(hippoRoot, tenantId, churnDryRun)) {
    if (result.error) {
      printError(`Churn-staleness check failed for ${root}: ${result.error}`);
      churnFailed = true;
      continue;
    }
    if (result.preview.length === 0) {
      console.log(`No churn-stale candidates in ${root}.`);
    } else if (churnDryRun) {
      console.log(
        `DRY RUN - ${result.marked} memories in ${root} WOULD be tagged churn-stale (${result.alreadyMarked} already tagged):`,
      );
    } else {
      console.log(
        `Tagged ${result.marked} memories churn-stale in ${root} (${result.alreadyMarked} already tagged):`,
      );
    }
    result.preview.forEach((p) =>
      console.log(
        `   ${p.id}  ${p.evidence}  ${p.already ? '(already) ' : ''}${inFrame(p.untrusted, p.headline)}`,
      ),
    );
    if (result.skippedPinned.length > 0) {
      console.log(
        `Skipped ${result.skippedPinned.length} pinned: ${result.skippedPinned.join(', ')}`,
      );
    }
  }
  if (churnFailed) throw new CliExit(1);
}

export async function handleInvalidate({
  hippoRoot,
  tenantId,
  args,
  flags,
}: CommandContext): Promise<void> {
  requireInit(hippoRoot);
  if (boolFlag(flags, 'churn')) return invalidateChurn(hippoRoot, tenantId, args, flags);
  const target = oneTextArg(args, 'pattern');
  if (flagValueless(flags, 'id')) {
    // Value-less --id must never silently fall through to pattern mode (pattern mode writes
    // broadly; an ignored --id reverses user intent).
    fail('--id requires a memory id');
  }
  const onlyId = stringFlag(flags, 'id');
  const dryRun = boolFlag(flags, 'dry-run');
  if ((target && onlyId) || (!target && !onlyId)) {
    printError('Usage: hippo invalidate "<old pattern>" [--dry-run] [--reason "<why>"]');
    printError('       hippo invalidate --id <memory-id> [--dry-run] [--reason "<why>"]');
    fail(
      'Pass a pattern OR --id, not both. Tag matching is EXACT: the full pattern must equal a tag.',
    );
  }
  const reason = nonEmptyStringFlag(flags, 'reason') ?? null;
  const invTarget: api.InvalidationTarget = {
    from: target || `id:${onlyId}`,
    to: reason,
    type: 'migration',
  };
  const result = await api.memoryInvalidate(cliApiContext(hippoRoot, tenantId), invTarget, {
    dryRun,
    onlyId,
  });
  printInvalidateResult(result, target ? `"${target}"` : `--id ${onlyId}`);
}

function printInvalidateResult(
  result: api.InvalidationResult & api.RemovalReport,
  label: string,
): void {
  if (result.dryRun) {
    if (result.invalidated === 0) {
      console.log(`DRY RUN - no memories would match ${label}.`);
    } else {
      console.log(`DRY RUN - ${result.invalidated} memories WOULD be invalidated:`);
      result.preview.forEach((p) => console.log(`   ${p.id}  ${inFrame(p.untrusted, p.headline)}`));
      console.log('The copies that hippo shared of them go too.');
    }
  } else if (result.invalidated === 0) {
    console.log(`No memories matched ${label}.`);
  } else {
    console.log(`Invalidated ${result.invalidated} memories referencing ${label}.`);
    result.targets.forEach((id) => console.log(`   ${id}`));
  }
  if (result.skippedPinned.length > 0) {
    console.log(
      `Skipped ${result.skippedPinned.length} pinned: ${result.skippedPinned.join(', ')}`,
    );
  }
  printAlsoRemoved(result, 'out of date');
}
