// The StopFailure hook of Claude Code: a turn that ended at a limit marks its session as stopped,
// until the next prompt or the session end.
import {
  hookPayloadSessionId,
  hookPayloadString,
  isSubagentPayload,
} from '../../../base/util/hook-payload.js';
import { errorFields, errorMessage, log } from '../../../base/util/log.js';
import { isPointerSafeId } from '../../../base/util/session-id.js';
import { isInitialized } from '../../../host/project-identity.js';
import { cliRequest, cliStore } from '../api-context.js';
import type { CommandContext } from '../flag-values.js';
import { hookStoreRoot } from '../hook-runtime.js';
import { readHookStdin } from '../stdin.js';

const MAX_FOLDER_CHARS = 1000;

/** The session and folder of a stop at a limit; null for any other error and for a sub-agent. */
function limitStop(text: string | undefined): { sessionId: string; folder: string } | null {
  // The host's own mark of the error; the words of the message are never read.
  if (hookPayloadString(text, 'error') !== 'rate_limit' || isSubagentPayload(text)) return null;
  const sessionId = hookPayloadSessionId(text);
  if (sessionId === null || !isPointerSafeId(sessionId)) return null;
  const cwd = (hookPayloadString(text, 'cwd') ?? '').replace(/\p{Cc}/gu, '');
  return { sessionId, folder: cwd.slice(0, MAX_FOLDER_CHARS) };
}

/** Every path exits 0 and prints nothing. */
export async function handleStopFailure({ hippoRoot, tenantId }: CommandContext): Promise<void> {
  try {
    const stop = limitStop((await readHookStdin()).text);
    if (stop === null) return;
    await cliRequest(async () => {
      const root = hookStoreRoot(hippoRoot);
      if (!isInitialized(root)) return;
      await cliStore(root).sessions.markStopped?.(tenantId, stop.sessionId, stop.folder);
    });
  } catch (err) {
    log.warn(`stop-failure: no mark: ${errorMessage(err)}`, errorFields(err));
  }
}
