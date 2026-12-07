export interface WaitForOptions {
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  /** Named in the timeout error so a failure says what never happened. */
  readonly what?: string;
  /** A throw from `check` counts as "not yet", for a store another process holds locked; the last one is named in the timeout error. */
  readonly retryOnThrow?: boolean;
}

type Poll = { readonly met: true } | { readonly met: false; readonly lastError: unknown };

async function poll(
  check: () => boolean | Promise<boolean>,
  timeoutMs: number,
  intervalMs: number,
  retryOnThrow: boolean,
): Promise<Poll> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      if (await check()) return { met: true };
    } catch (err) {
      if (!retryOnThrow) throw err;
      lastError = err;
    }
    if (Date.now() >= deadline) return { met: false, lastError };
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export async function tryWaitFor(
  check: () => boolean | Promise<boolean>,
  opts: Pick<WaitForOptions, 'timeoutMs' | 'intervalMs'> = {},
): Promise<boolean> {
  const { timeoutMs = 10_000, intervalMs = 20 } = opts;
  return (await poll(check, timeoutMs, intervalMs, false)).met;
}

export async function waitFor(check: () => boolean | Promise<boolean>, opts: WaitForOptions = {}): Promise<void> {
  const { timeoutMs = 10_000, intervalMs = 20, what = 'condition', retryOnThrow = false } = opts;
  const result = await poll(check, timeoutMs, intervalMs, retryOnThrow);
  if (result.met) return;
  const cause = result.lastError;
  const detail = cause === undefined ? '' : ` (last error: ${cause instanceof Error ? cause.message : String(cause)})`;
  throw new Error(`${what} not met within ${timeoutMs} ms${detail}`);
}
