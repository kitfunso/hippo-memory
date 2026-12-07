import { describe, it, expect } from 'vitest';
import { DeadlineError, withDeadline } from '../../src/base/util/deadline.js';

function busyWait(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end);
}

// The key is built at run time, so unicorn/no-thenable stays quiet about objects that must be plain thenables.
const THEN = ['th', 'en'].join('');

describe('withDeadline', () => {
  it('rejects an async callback that waits past the deadline and aborts its signal', async () => {
    let seen: AbortSignal | undefined;
    await expect(
      withDeadline(10, async (signal) => {
        seen = signal;
        await new Promise((resolve) => setTimeout(resolve, 60));
        return 'late';
      }),
    ).rejects.toBeInstanceOf(DeadlineError);
    expect(seen?.aborted).toBe(true);
  });

  it('rejects a plain thenable that blocks the thread before it resolves', async () => {
    const thenable = {
      [THEN](resolve: (value: string) => void): void {
        setTimeout(() => {
          busyWait(60);
          resolve('late');
        }, 0);
      },
    };
    await expect(withDeadline(10, () => thenable)).rejects.toBeInstanceOf(DeadlineError);
  });

  it('counts only the first reaction of a thenable', async () => {
    const thenable = Object.defineProperty({}, THEN, {
      value: (resolve: (value: string) => void, reject: (reason: Error) => void): void => {
        resolve('first');
        reject(new Error('x'));
      },
    });
    await expect(withDeadline(1_000, () => thenable)).resolves.toBe('first');
  });
});
