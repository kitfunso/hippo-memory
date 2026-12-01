import { appendFileSync } from 'node:fs';

export async function __replayWrap(log, row, context, body) {
  const note = (entry) => appendFileSync(log, `${JSON.stringify({ row, id: context?.task?.id ?? null, ...entry })}\n`);
  note({ event: 'start' });
  try {
    const value = await body();
    note({ event: 'returned' });
    return value;
  } catch (error) {
    const aborted = context?.signal?.aborted ?? null;
    note({ event: 'threw', message: String(error?.message ?? error), aborted });
    throw error;
  }
}
