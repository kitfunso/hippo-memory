import { HttpError } from '../../base/errors/http-errors.js';
import { deadlineMsOr, withDeadline } from '../../base/util/deadline.js';
import { errorFields, log } from '../../base/util/log.js';
import { Lru } from '../../base/util/lru.js';
import { MINUTE_MS } from '../../base/util/time.js';
import { LIMITER_MAX_KEYS } from './rate-limit.js';
import type { KeyMakerActive, KeyMakerCall } from './types.js';

const DEFAULT_KEY_MAKER_DEADLINE_MS = 5000;
const LOGIN_UNAVAILABLE = 'company login unavailable';
const MAKER_GONE =
  'the person who made this API key is no longer in the company login; ask an admin for a new key';

/** Throws unless the company login still knows the person who made a key. */
export type KeyMakerCheck = (call: KeyMakerCall) => Promise<void>;

async function askLogin(
  hook: KeyMakerActive,
  call: KeyMakerCall,
  deadlineMs: number,
): Promise<boolean> {
  let active: boolean;
  try {
    active = await withDeadline(deadlineMs, (signal) => hook(call, signal));
  } catch (err) {
    log.error('key maker hook failed', errorFields(err));
    throw new HttpError(503, LOGIN_UNAVAILABLE);
  }
  if (active === true || active === false) return active;
  log.error('key maker hook answered something other than true or false');
  throw new HttpError(503, LOGIN_UNAVAILABLE);
}

/** Asks `hook` at most once a minute for each person, and keeps a failure for that minute too. */
export function keyMakerCheck(hook: KeyMakerActive, timeoutMs: number | undefined): KeyMakerCheck {
  const deadlineMs = deadlineMsOr(timeoutMs, DEFAULT_KEY_MAKER_DEADLINE_MS);
  const asks = new Lru<{ readonly askedAt: number; readonly active: Promise<boolean> }>(
    LIMITER_MAX_KEYS,
  );
  return async (call) => {
    const person = JSON.stringify([call.tenantId, call.maker]);
    // The minute runs from the start of the ask, so a slow login makes no removal late.
    const askedAt = performance.now();
    let ask = asks.get(person);
    if (!ask || askedAt - ask.askedAt >= MINUTE_MS) {
      ask = { askedAt, active: askLogin(hook, call, deadlineMs) };
      asks.set(person, ask);
    }
    if (!(await ask.active)) throw new HttpError(401, MAKER_GONE);
  };
}
