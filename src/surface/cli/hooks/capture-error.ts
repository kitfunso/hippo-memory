// The PostToolUseFailure hook: logs a failed tool call.
import { errorFields, errorMessage, log } from '../../../base/util/log.js';
import { parseJson } from '../../../base/util/json.js';
import { isInitialized } from '../../../host/project-identity.js';
import { flushDeliveryRecorder, startToolFailureRecorder } from '../../../api/ledger-db.js';
import { captureToolFailure } from '../../capture/capture-error.js';
import { readHookStdin } from '../stdin.js';
import { cliApiContext, cliHookRequest } from '../api-context.js';
import type { CommandContext } from '../flag-values.js';
import { hookPayloadSessionId } from '../../../base/util/hook-payload.js';
import { chatStoreRoot, hookRuntime, hostSessionId, payloadCwdRoot } from '../hook-runtime.js';

/** Every path exits 0, and nothing is created when no store exists, since the hook fires in
 * every directory. */
export async function handleCaptureError({
  hippoRoot,
  tenantId,
  flags,
}: CommandContext): Promise<void> {
  const { text } = await readHookStdin();
  try {
    const own = payloadCwdRoot(hippoRoot, text, hookRuntime(flags));
    const root = await chatStoreRoot(own, hookPayloadSessionId(text, null));
    const payload = (text ?? '').trim();
    if (root !== null && isInitialized(root) && payload) {
      const failure = parseJson(payload);
      // Built inside the hook's request, so the recorder and the capture share its one handle.
      await cliHookRequest(async () => {
        const ctx = cliApiContext(root, tenantId);
        const rec = await startToolFailureRecorder(ctx, {
          stdinText: text,
          runtime: hookRuntime(flags),
          envSessionId: hostSessionId(),
        });
        try {
          await captureToolFailure(ctx, failure, (id) => rec?.logged(id));
        } finally {
          await flushDeliveryRecorder(rec);
        }
      });
    }
  } catch (err) {
    // A malformed payload or store error must never fail the agent's tool call, so it is reported
    // and dropped.
    log.warn(`failure capture skipped: ${errorMessage(err)}`, errorFields(err));
  }
}
