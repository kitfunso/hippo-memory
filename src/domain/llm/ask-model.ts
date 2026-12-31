import {
  describeLlmFailure,
  isPermanentFailure,
  llmFailureFields,
  type Llm,
  type LlmReply,
  type LlmUsage,
} from '../../base/ports/llm.js';
import { errorFields, errorMessage, type LineLog } from '../../base/util/log.js';

interface AskOptions {
  readonly what: string;
  readonly model: string;
  readonly maxTokens: number;
  readonly timeoutMs: number;
  readonly log: LineLog;
}

type Asked = ({ ok: true; text: string } | { ok: false; stop: boolean }) & {
  readonly usage?: LlmUsage;
};

/** Asks nothing with no time left. Masks nothing, so the caller must mask each text first. */
export async function askModel(llm: Llm, prompt: string, options: AskOptions): Promise<Asked> {
  const { what, model, maxTokens, log } = options;
  const timeoutMs = Math.floor(options.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    log(`${what} skipped: no time left to ask the model`);
    return { ok: false, stop: true };
  }
  const signal = AbortSignal.timeout(timeoutMs);
  let reply: LlmReply;
  try {
    reply = await llm.send({ model, maxTokens, prompt, signal });
  } catch (err) {
    // The port never throws, but the caller must outlive an adapter that does.
    log(`${what} skipped: the model call threw: ${errorMessage(err)}`, {
      fields: errorFields(err),
    });
    return { ok: false, stop: signal.aborted };
  }
  if (reply.ok) return reply;
  const { failure, usage } = reply;
  const cause = signal.aborted
    ? `the model call passed ${timeoutMs / 1000} s`
    : describeLlmFailure(failure);
  log(`${what} skipped: ${cause}`, { fields: llmFailureFields(failure) });
  const stop = signal.aborted || isPermanentFailure(failure);
  return { ok: false, stop, ...(usage && { usage }) };
}
