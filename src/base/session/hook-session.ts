import { isSubagentPayload } from '../util/hook-payload.js';
import { isJsonObject, isJsonString, type JsonValue } from '../util/json.js';
import { errorFields, errorMessage, log } from '../util/log.js';

export interface ContextSession {
  readonly currentSessionId: string | undefined;
  readonly ledgerSessionId: string | undefined;
  readonly payloadSessionId: string | undefined;
  readonly prompt: string | undefined;
}

interface HookPayload {
  readonly sessionId?: string;
  readonly prompt?: string;
}

function readHookPayload(stdinText: string | undefined): HookPayload {
  let sessionId: string | undefined;
  let prompt: string | undefined;
  if (stdinText && stdinText.trim() !== '') {
    try {
      const payload: JsonValue = JSON.parse(stdinText.trim());
      const sid = isJsonObject(payload) ? payload['session_id'] : undefined;
      const raw = isJsonObject(payload) ? payload['prompt'] : undefined;
      if (isJsonString(sid) && sid.trim() !== '') sessionId = sid;
      if (isJsonString(raw)) prompt = raw;
    } catch (err) {
      log.debug(`context: hook payload is not JSON: ${errorMessage(err)}`, errorFields(err));
    }
  }
  return { sessionId, prompt };
}

export function hookContextSession(
  stdinText: string | undefined,
  envSessionId: string | undefined,
): ContextSession {
  const payload = readHookPayload(stdinText);
  let payloadSessionId = payload.sessionId;
  const currentSessionId = payloadSessionId ?? envSessionId;
  const subagent = isSubagentPayload(stdinText);
  const ledgerSessionId = subagent ? undefined : currentSessionId;
  if (subagent) payloadSessionId = undefined;
  return { currentSessionId, ledgerSessionId, payloadSessionId, prompt: payload.prompt };
}
