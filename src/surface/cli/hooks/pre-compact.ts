// The PreCompact hook: records the compaction and saves a working-state snapshot before the host
// summarises.
import { flushDeliveryRecorder, startDeliveryRecorder } from '../../../api/ledger-db.js';
import { envCaptureScripted } from '../../../base/util/env.js';
import { preCompactHook, type PreCompactOptions } from '../../capture/compact.js';
import { readHookStdin } from '../stdin.js';
import { cliApiContext, cliHookRequest, cliStore } from '../api-context.js';
import { type CommandContext, stringFlag } from '../flag-values.js';
import {
  compactionStores,
  hookRuntime,
  hostSessionId,
  leftToCursorsOwn,
  payloadCwdRoot,
  resetHookInjection,
} from '../hook-runtime.js';
import { hookPayloadSessionId } from '../../../base/util/hook-payload.js';

export async function handlePreCompact({
  hippoRoot,
  tenantId,
  flags,
}: CommandContext): Promise<void> {
  const runtime = hookRuntime(flags);
  const cursor =
    runtime === 'cursor' ? await (await import('./cursor-turn.js')).cursorCompaction() : undefined;
  if (cursor === null) return;
  // Bounded wait, not a TTY guard: an idle non-TTY pipe must not hang.
  const { text: stdinText, timedOut: stdinTimedOut } = cursor ?? (await readHookStdin());
  if (runtime === 'claude-code' && (await leftToCursorsOwn('pre-compact', stdinText))) return;
  const root = payloadCwdRoot(hippoRoot, stdinText, runtime);
  const stores = await compactionStores(root, hookPayloadSessionId(stdinText, null));
  if (stores === null) return;
  const steps = runtime === 'codex' ? await codexCompactionSteps() : cursor?.steps;
  await cliHookRequest(async () => {
    // Started before any store wait, so two fires of one hook carry timestamps close enough to
    // match as duplicates.
    const rec = await startDeliveryRecorder(cliApiContext(stores.books, tenantId), {
      stdinText,
      runtime,
      eventType: 'pre-compact',
      envSessionId: hostSessionId(),
    });
    await resetHookInjection(root, tenantId, stdinText, null);
    // Started at the boundary, so the row lands then; awaited after, as the boundary callback
    // cannot wait.
    let flushed: Promise<void> | undefined;
    try {
      await preCompactHook(stores.notes, cliStore(stores.notes), {
        tenantId,
        stdinText,
        stdinTimedOut,
        logFile: cursor?.logFile ?? stringFlag(flags, 'log-file'),
        runtime,
        scriptedIsHuman: envCaptureScripted(),
        ...steps,
        onBoundary: (printed) => {
          rec?.delivered(
            printed === null ? { state: 'empty' } : { state: 'sent', emittedText: printed },
          );
          flushed = flushDeliveryRecorder(rec);
        },
      });
    } finally {
      await flushed;
    }
  });
}

/** What a Codex compaction adds to the snapshot: the check of its rollout, and the save of its turns. */
async function codexCompactionSteps(): Promise<
  Pick<PreCompactOptions, 'refuse' | 'afterSnapshot'>
> {
  const { codexChatSkip } = await import('../../capture/codex-rollout.js');
  const { saveCodexCompaction } = await import('./codex-compaction.js');
  return {
    refuse: (input) => codexChatSkip(input, envCaptureScripted()),
    afterSnapshot: (input, logFile) => saveCodexCompaction('PreCompact', input, logFile),
  };
}
