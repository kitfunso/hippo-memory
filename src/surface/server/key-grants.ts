import { HttpError } from '../../base/errors/http-errors.js';
import { deadlineMsOr, withDeadline } from '../../base/util/deadline.js';
import { type JsonValue, isJsonObject, isJsonString } from '../../base/util/json.js';
import { MAX_ID_LEN } from '../../base/util/limits.js';
import { errorFields, log } from '../../base/util/log.js';
import type { KeyGrants, KeyGrantsAnswer, KeyGrantsCall } from './types.js';

const MAX_KEY_GRANTS = 1024;
const KEY_GRANTS_UNAVAILABLE = 'key grants unavailable';
const DEFAULT_KEY_GRANTS_DEADLINE_MS = 5000;
const BAD_ANSWER = `key grants hook answered something other than one or two lists of at most ${MAX_KEY_GRANTS} scopes`;

function grantsOf(answer: JsonValue | undefined): readonly string[] | null {
  if (!Array.isArray(answer)) return null;
  const length = answer.length;
  if (!Number.isInteger(length) || length < 0 || length > MAX_KEY_GRANTS) return null;
  const kept: string[] = [];
  for (let i = 0; i < length; i++) {
    const entry = answer[i];
    if (!isJsonString(entry) || entry.length > MAX_ID_LEN) return null;
    kept.push(entry);
  }
  return kept;
}

function answerOf(answer: JsonValue | undefined): KeyGrantsAnswer | null {
  if (!isJsonObject(answer)) {
    const scopes = grantsOf(answer);
    return scopes && { scopes };
  }
  // Each list is read once: a getter on plugin code could answer differently the second time.
  const { scopes: read, reviewScopes: review } = answer;
  const scopes = grantsOf(read);
  if (scopes === null) return null;
  if (review === undefined) return { scopes };
  const reviewScopes = grantsOf(review);
  return reviewScopes && { scopes, reviewScopes };
}

export async function askKeyGrants(
  hook: KeyGrants,
  call: KeyGrantsCall,
  timeoutMs: number | undefined,
): Promise<KeyGrantsAnswer> {
  let answer: JsonValue | undefined;
  try {
    const deadlineMs = deadlineMsOr(timeoutMs, DEFAULT_KEY_GRANTS_DEADLINE_MS);
    // SAFETY: a JS hook may return any value; answerOf checks the shape and each entry it reads.
    answer = (await withDeadline(deadlineMs, (signal) => hook(call, signal))) as JsonValue;
  } catch (err) {
    log.error('key grants hook failed', errorFields(err));
    throw new HttpError(503, KEY_GRANTS_UNAVAILABLE);
  }
  let granted: KeyGrantsAnswer | null;
  try {
    granted = answerOf(answer);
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
