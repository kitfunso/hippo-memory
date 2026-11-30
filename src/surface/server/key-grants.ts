import { HttpError } from '../../base/errors/http-errors.js';
import { deadlineMsOr, withDeadline } from '../../base/util/deadline.js';
import { type JsonValue, isJsonString } from '../../base/util/json.js';
import { MAX_ID_LEN } from '../../base/util/limits.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import type { KeyGrants, KeyGrantsCall } from './types.js';

const MAX_KEY_GRANTS = 1024;
const KEY_GRANTS_UNAVAILABLE = 'key grants unavailable';
const DEFAULT_KEY_GRANTS_DEADLINE_MS = 5000;
const BAD_ANSWER = `key grants hook answered something other than a list of at most ${MAX_KEY_GRANTS} scopes`;

function grantsOf(answer: JsonValue | undefined): readonly string[] | null {
  if (!Array.isArray(answer) || answer.length > MAX_KEY_GRANTS) return null;
  const kept: string[] = answer.filter((s): s is string => isJsonString(s));
  return kept.some((s) => s.length > MAX_ID_LEN) ? null : kept;
}

export async function askKeyGrants(
  hook: KeyGrants,
  call: KeyGrantsCall,
  timeoutMs: number | undefined,
): Promise<readonly string[]> {
  let answer: JsonValue | undefined;
  try {
    const deadlineMs = deadlineMsOr(timeoutMs, DEFAULT_KEY_GRANTS_DEADLINE_MS);
    // SAFETY: a JS hook may return any value; grantsOf checks the shape and each entry it reads.
    answer = (await withDeadline(deadlineMs, (signal) => hook(call, signal))) as JsonValue;
  } catch (err) {
    log.error(`key grants hook failed: ${errorMessage(err)}`, errorFields(err));
    throw new HttpError(503, KEY_GRANTS_UNAVAILABLE);
  }
  let granted: readonly string[] | null;
  try {
    granted = grantsOf(answer);
  } catch (err) {
    log.error(BAD_ANSWER, errorFields(err));
    throw new HttpError(503, KEY_GRANTS_UNAVAILABLE);
  }
  if (granted === null) {
    log.error(BAD_ANSWER);
    throw new HttpError(503, KEY_GRANTS_UNAVAILABLE);
  }
  return granted;
}
