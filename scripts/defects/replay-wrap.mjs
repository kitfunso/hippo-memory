import { appendFileSync } from 'node:fs';
import { TestRunner } from 'vitest';

export async function __replayWrap(log, row, body) {
  const test = TestRunner.getCurrentTest();
  const note = (entry) => appendFileSync(log, `${JSON.stringify({ row, id: test?.id ?? null, ...entry })}\n`);
  note({ event: 'start' });
  try {
    const value = await body();
    note({ event: 'returned' });
    return value;
  } catch (error) {
    const aborted = test?.context?.signal?.aborted ?? null;
    note({ event: 'threw', message: String(error?.message ?? error), aborted });
    throw error;
  }
}
