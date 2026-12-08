/** `write` with `gate` run once before the first call goes through; later calls wait on the same gate. */
export function gateFirstWrite<A extends unknown[], R>(
  write: (...args: A) => Promise<R>,
  gate: (...args: A) => Promise<void>,
): (...args: A) => Promise<R> {
  let passed: Promise<void> | undefined;
  return async (...args) => {
    passed ??= gate(...args);
    await passed;
    return write(...args);
  };
}
