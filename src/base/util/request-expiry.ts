import { DeadlineExceededError } from '../errors/http-errors.js';
import { REQUEST_LATE, type RequestLimits } from './request-scope.js';

export function requestExpiry<E>(
  limits: RequestLimits,
  cause?: E,
): DeadlineExceededError | undefined {
  if (limits.deadline?.passed() !== true) return undefined;
  if (cause instanceof DeadlineExceededError) return cause;
  const reason: unknown = limits.signal?.reason;
  return reason instanceof DeadlineExceededError ? reason : new DeadlineExceededError(REQUEST_LATE);
}
