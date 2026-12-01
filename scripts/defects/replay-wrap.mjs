import { appendFileSync } from 'node:fs';

export async function __replayWrap(side, row, body) {
  try {
    return await body();
  } catch (error) {
    appendFileSync(side, `${JSON.stringify({ row, message: String(error?.message ?? error) })}\n`);
    throw error;
  }
}
