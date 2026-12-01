import { appendFileSync } from 'node:fs';

export function __replayWrap(log, row, test) {
  async function replayed(context, ...rest) {
    const note = (entry) =>
      appendFileSync(log, `${JSON.stringify({ row, id: context?.task?.id ?? null, ...entry })}\n`);
    note({ event: 'start' });
    try {
      const value = await test.call(this, context, ...rest);
      note({ event: 'returned' });
      return value;
    } catch (error) {
      note({ event: 'threw', message: String(error?.message ?? error), aborted: context?.signal?.aborted ?? null });
      throw error;
    }
  }
  replayed.toString = () => test.toString();
  return replayed;
}
