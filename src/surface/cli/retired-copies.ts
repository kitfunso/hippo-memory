// Takes away the shared copies of the rules a capture retired; a hook loads this only when one was.
import { reportRetiredRules } from '../../api/memories/removal.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { log } from '../../base/util/log.js';
import { copyFailure, removalLines } from '../render/also-removed.js';
import { globalStoreName } from './also-removed.js';
import { cliApiContext } from './api-context.js';

/** The lines that say what went. A copy that could not go is a warning: the capture itself is done. */
export async function dropRetiredCopies(
  root: string,
  reversals: readonly MemoryEntry[],
  project: readonly string[],
): Promise<readonly string[]> {
  const ctx = cliApiContext(root, reversals[0].tenantId);
  const report = await reportRetiredRules(ctx, reversals, project);
  const globalStore = globalStoreName();
  const failure = copyFailure(report, globalStore, 'replaced');
  if (failure !== undefined) log.warn(failure);
  return removalLines(report, globalStore);
}
