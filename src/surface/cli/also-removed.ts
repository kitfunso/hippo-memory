// Prints what each removing command says about the rows that went with a memory.
import type { RemovalReport } from '../../api/index.js';
import { copyFailure, removalLines } from '../render/also-removed.js';
import { cliGlobalRoot } from './cli-global.js';
import { fail } from './exit.js';

/** The folder a command must run in to reach a copy, as a reply names it. */
export const globalStoreName = (): string => `\`${cliGlobalRoot()}\``;

/** A copy that could not go ends the command as failed, after the lines. */
export function printAlsoRemoved(report: RemovalReport, fate?: 'replaced' | 'out of date'): void {
  const globalStore = globalStoreName();
  for (const line of removalLines(report, globalStore)) console.log(line);
  const failure = copyFailure(report, globalStore, fate);
  if (failure !== undefined) fail(failure);
}
