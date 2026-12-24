// Prints what each removing command says about the rows that went with a memory.
import type { RemovalReport } from '../../api/index.js';
import { copyFailure, removalLines } from '../render/also-removed.js';
import { fail } from './exit.js';

/** A copy that could not go ends the command as failed, after the lines. */
export function printAlsoRemoved(report: RemovalReport, fate?: 'replaced'): void {
  for (const line of removalLines(report)) console.log(line);
  const failure = copyFailure(report, fate);
  if (failure !== undefined) fail(failure);
}
