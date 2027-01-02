// `hippo capture-error`, run by the Claude Code PostToolUseFailure hook: each failure goes to the
// failure log, which tells a repeat by its hash. It never becomes a memory, as the raw output of a
// failed tool is no lesson.
import type { ContextWith } from '../../api/types.js';
import { failureHash } from '../../base/records/failure-repeats.js';
import { lessonFromFailure, payloadString } from './failure-reading.js';
import type { JsonValue } from '../../base/util/json.js';
import type { CaptureErrorOutcome } from '../../base/ports/store/rejections.js';

/** The store a failure is logged in. */
export type FailureTarget = Pick<ContextWith<'failureLog'>, 'tenantId' | 'store'>;

/** Logs one failure. `onLogged` gets the row id, or null when the write threw; the throw goes on. */
export async function captureToolFailure(
  { store, tenantId }: FailureTarget,
  payload: JsonValue,
  onLogged?: (failureId: number | null) => void,
): Promise<CaptureErrorOutcome> {
  const reading = lessonFromFailure(payload);
  const outcome = 'skip' in reading ? reading.skip : 'stored';
  const hash = (s: string | null): string | null => (s === null ? null : failureHash(s));
  let id: number | null = null;
  try {
    id = await store.failureLog.record({
      tenantId,
      sessionId: payloadString(payload, 'session_id'),
      tool: payloadString(payload, 'tool_name'),
      outcome,
      rule: 'rule' in reading ? reading.rule : null,
      sigHash: hash(reading.text),
      detailHash: hash(reading.detail),
    });
  } finally {
    onLogged?.(id);
  }
  return outcome;
}
