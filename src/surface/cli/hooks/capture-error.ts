// The PostToolUseFailure hook: stores a failed tool call as an error memory.
import * as path from 'node:path';
import { CLI_ACTOR } from '../../../base/scope/actor.js';
import { inGlobalStore, projectId, projectNames } from '../../../base/scope/project-identity.js';
import { errorFields, errorMessage, log } from '../../../base/util/log.js';
import { parseJson } from '../../../base/util/json.js';
import { isInitialized } from '../../../host/project-identity.js';
import { flushDeliveryRecorder, startToolFailureRecorder } from '../../../api/ledger-db.js';
import { captureToolFailure, type LessonCaller } from '../../capture/capture-error.js';
import { detachedEmbedder } from '../../../api/embeddings.js';
import { withDetached } from '../../../api/detached.js';
import { readHookStdin } from '../stdin.js';
import { cliApiContext, cliHookRequest, cliMachine } from '../api-context.js';
import type { CommandContext } from '../flag-values.js';
import { hookPayloadSessionId } from '../../../base/util/hook-payload.js';
import { chatStoreRoot, hookRuntime, hostSessionId, payloadCwdRoot } from '../hook-runtime.js';

/** The folder a failure in the shared store came from; a store of its own names its folder. */
function sharedCaller(own: string, root: string): LessonCaller | undefined {
  if (root === own) return undefined;
  const project = inGlobalStore(cliMachine().projectIdentity(path.dirname(own)));
  // A repeat of a lesson that names no project is one too.
  const origins = [...projectNames(project), ''];
  return { actor: CLI_ACTOR, originProject: projectId(project), origins, scope: null };
}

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
        const caller = sharedCaller(own, root);
        const folder = { store: ctx.store, config: ctx.config, embedderFor: ctx.infra.embedderFor };
        try {
          return await withDetached(ctx, (detached) => {
            const embed = detachedEmbedder(folder, ctx.infra, detached);
            return captureToolFailure({ ...ctx, embed, caller }, failure, (id) => rec?.logged(id));
          });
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
