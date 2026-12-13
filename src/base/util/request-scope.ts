// A request's log id, and the deadline type its Context carries. A leaf module, so the logger can
// read the request id without importing the store layer.
import { AsyncLocalStorage } from 'node:async_hooks';

/** What the one ambient scope carries. */
interface RequestScope {
  /** Ties every log line written inside the scope to one request. */
  readonly requestId: string | undefined;
}

const DEFAULT_REQUEST_DEADLINE_MS = 120_000;

/** How long a request may run: 120 s, or the HIPPO_REQUEST_DEADLINE_MS value the root read,
 * where 0 turns it off. */
export function requestDeadlineMs(configured?: number): number {
  return configured ?? DEFAULT_REQUEST_DEADLINE_MS;
}

export function threadClockNow(): number {
  return performance.timeOrigin + performance.now();
}

export function clockPassed(at: number | undefined): boolean {
  return at !== undefined && at <= threadClockNow();
}

/**
 * When a request must be answered, and the store calls it still waits on: the store ends each of
 * those soon after `at`, with the outcome only it knows.
 */
export class RequestDeadline {
  readonly at: number;
  #storeCalls = 0;
  #whenIdle: (() => void)[] = [];

  constructor(withinMs: number) {
    this.at = threadClockNow() + withinMs;
  }

  passed(): boolean {
    return clockPassed(this.at);
  }

  /** Counts `call` as one the request waits on until it settles. */
  track<T>(call: Promise<T>): Promise<T> {
    this.#storeCalls += 1;
    const done = (): void => {
      this.#storeCalls -= 1;
      if (this.#storeCalls > 0) return;
      for (const idle of this.#whenIdle.splice(0)) idle();
    };
    call.then(done, done);
    return call;
  }

  /**
   * Runs `fn` now, or once the last store call the request waits on has settled; every function
   * registered meanwhile runs, in order.
   */
  onceIdle(fn: () => void): void {
    if (this.#storeCalls === 0) fn();
    else this.#whenIdle.push(fn);
  }
}

/** What a root hands one request's calls: the deadline its reply waits on, and the signal that
 * fires past it. */
export interface RequestLimits {
  readonly deadline?: RequestDeadline | undefined;
  readonly signal?: AbortSignal | undefined;
  /** A read the request can do without, so the store refuses it before it waits in the last free slot. */
  readonly optional?: boolean | undefined;
}

export const REQUEST_LATE =
  'the request did not finish by its deadline and was abandoned; a write it started may or may not be saved';

function earlier(
  a: RequestDeadline | undefined,
  b: RequestDeadline | undefined,
): RequestDeadline | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return b.at < a.at ? b : a;
}

export function narrowedLimits(outer: RequestLimits, inner: RequestLimits): RequestLimits {
  const signals = [outer.signal, inner.signal].filter((s) => s !== undefined);
  const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  const narrowed: RequestLimits = { deadline: earlier(outer.deadline, inner.deadline), signal };
  return outer.optional === true || inner.optional === true
    ? { ...narrowed, optional: true }
    : narrowed;
}

// Only the log request id lives in AsyncLocalStorage; a request's deadline and signal ride on its
// Context.
export const requestScopes = new AsyncLocalStorage<RequestScope>();

/** The id of the request this code runs for, if any. */
export function currentRequestId(): string | undefined {
  return requestScopes.getStore()?.requestId;
}

/** Runs `fn` with `requestId` on every log line it writes, including the ones from timers and
 * promises it starts. */
export function runWithRequestId<T>(requestId: string | undefined, fn: () => T): T {
  return requestScopes.run({ requestId }, fn);
}
