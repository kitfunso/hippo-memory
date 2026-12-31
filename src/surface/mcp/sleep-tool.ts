// hippo_sleep: runs the store's sleep through the host's runner and says in counts what it did.
import { mapApiError } from '../../api/error-reply.js';
import type { SleepResult } from '../../api/index.js';
import { sleepWasRefused } from '../../api/sleep/one-sleep.js';
import { sharedStoreOf } from '../../api/types.js';
import { DeadlineError, withDeadline } from '../../base/util/deadline.js';
import { envRequestDeadlineMs } from '../../base/util/env.js';
import { plural } from '../../base/util/format.js';
import { requestDeadlineMs } from '../../base/util/request-scope.js';
import { sleepEventLines } from '../render/sleep-events.js';
import { ToolRefusal } from './memory-tools.js';
import { mcpApiContext, type ToolCall } from './protocol.js';
import { boolArg } from './tool-args.js';
import { refusing } from './upkeep-tools.js';

// Common MCP clients give up on a call after 60 seconds.
const LONGEST_WAIT_MS = 45_000;
const MAX_DETAIL_LINES = 30;

/** Ends before the deadline of the whole call, or its timeout error would hide the answer. */
function waitMs(): number {
  const deadline = requestDeadlineMs(envRequestDeadlineMs());
  return deadline === 0 ? LONGEST_WAIT_MS : Math.min(LONGEST_WAIT_MS, deadline * 0.75);
}

const memories = (n: number): string => plural(n, 'memory', 'memories');

const refusedHere = (shared: boolean): ToolRefusal =>
  new ToolRefusal(
    (shared
      ? 'hippo_sleep is off for you: this store is shared, and a sleep works on every project and team in it. '
      : 'hippo_sleep is off for this key: a sleep works on the whole store. ') +
      "It needs a host admin key and a client on the server's own machine. The person who runs the server " +
      'can also run `hippo sleep` there.',
  );

function heldLine({ held, dryRun }: SleepResult): string[] {
  if (!held) return [];
  const what = `${held.junk} junk, ${plural(held.merges, 'merge')}`;
  return [`${dryRun ? 'Would hold' : 'Held'} for a person to review: ${what}.`];
}

const UNSHOWN: ReadonlySet<string> = new Set(['merged', 'replayed', 'dormantExpired']);
const FADED: ReadonlySet<string> = new Set(['dormant', 'removed', 'rescued']);

/** What went, in one number with its parts, then the ids. The merged texts stay out: a sleep spans every
 * tenant and private scope. */
function resultLines(result: SleepResult): string[] {
  const { dryRun, dormant = 0, dormantExpired = 0, removed, deduped, audit, events = [] } = result;
  const [copies, junk] = [deduped?.removed ?? 0, audit?.errorsRemoved ?? 0];
  const parts = `${dormant + removed} faded, ${copies} near copies, ${junk} junk`;
  const total = memories(dormant + removed + copies + junk);
  const shown = events.filter(({ kind }) => !UNSHOWN.has(kind));
  // One line for each faded memory comes last, so the cut never hides a pass that failed.
  const [each, passes] = [
    shown.filter(({ kind }) => FADED.has(kind)),
    shown.filter(({ kind }) => !FADED.has(kind)),
  ];
  const details = sleepEventLines([...passes, ...each], dryRun);
  const left = details.length - MAX_DETAIL_LINES;
  return [
    dryRun ? 'Dry run: nothing was changed.' : 'The sleep is done.',
    `${dryRun ? 'Would take' : 'Took'} ${total} out of active memory (${parts}).`,
    ...(dormant > 0
      ? [
          `${dryRun ? 'Would keep' : 'Kept'} ${dormant} of them dormant, so a person can bring them back.`,
        ]
      : []),
    ...(dormantExpired > 0
      ? [
          `${dryRun ? 'Would delete' : 'Deleted'} ${memories(dormantExpired)} for good after too long a time dormant.`,
        ]
      : []),
    `${dryRun ? 'Would merge' : 'Merged'} ${memories(result.mergedEpisodic)} into ${result.newSemantic} new.`,
    ...heldLine(result),
    ...details.slice(0, MAX_DETAIL_LINES),
    ...(left > 0 ? [`  and ${left} more lines`] : []),
  ];
}

/** The reply of a sleep whose call stopped waiting, for the next call of the same kind to give. */
const lateReplies = new Map<string, { readonly text: string; readonly at: number }>();
// After this time a call wants a sleep of its own, not old news.
const LATE_REPLY_MS = 3_600_000;
const lateKey = ({ hippoRoot }: ToolCall['ctx'], dryRun: boolean): string =>
  `${dryRun ? 'dry' : 'real'} ${hippoRoot}`;

function goesOn(ctx: ToolCall['ctx'], running: Promise<SleepResult>, dryRun: boolean): string {
  const what = dryRun ? 'The earlier dry run' : 'The earlier sleep';
  const keep = (end: string, lines: readonly string[]): void => {
    const at = ctx.infra.clock();
    const first = `${what} ${end} at ${at.toISOString()}. This call started nothing: call again for a new one.`;
    lateReplies.set(lateKey(ctx, dryRun), { text: [first, ...lines].join('\n'), at: at.getTime() });
  };
  const kept = running.then(
    (result) => {
      if (!sleepWasRefused(result)) keep('ended', resultLines(result));
    },
    (err) => {
      keep('failed', [mapApiError(err).message]);
      throw err;
    },
  );
  ctx.detached?.detach(kept);
  return (
    'The sleep still runs and goes on by itself, also when this chat ends. Until it is done, another ' +
    'hippo_sleep is refused. While this server runs, the next one after that tells how it ended.'
  );
}

export async function runSleepTool({ ctx, args }: ToolCall): Promise<string> {
  const { sleep } = ctx;
  if (sleep === undefined) throw refusedHere(sharedStoreOf(ctx));
  const dryRun = boolArg(args, 'dry_run');
  const late = lateReplies.get(lateKey(ctx, dryRun));
  lateReplies.delete(lateKey(ctx, dryRun));
  if (late !== undefined && ctx.infra.clock().getTime() - late.at < LATE_REPLY_MS) return late.text;
  const running = sleep(mcpApiContext(ctx), {
    dryRun,
    noShare: true,
    rewriteFile: true,
  });
  try {
    const result = await refusing(() => withDeadline(waitMs(), () => running));
    if (!sleepWasRefused(result)) return resultLines(result).join('\n');
    throw new ToolRefusal(
      `A sleep is already running on this store (since ${result.alreadyRunning.since}), so nothing was done. ` +
        'Try again when it has finished.',
    );
  } catch (err) {
    if (!(err instanceof DeadlineError)) throw err;
    return goesOn(ctx, running, dryRun);
  }
}
