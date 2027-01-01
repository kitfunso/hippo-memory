// The pair question at the end of a chat, in a file of its own so that the hook starts without it.
import { sortNewRules } from '../../../api/sleep/sort-pairs.js';
import { teeStdStreams } from '../../../host/stream-tee.js';
import { cliApiContext } from '../api-context.js';
import { sortedPairLines } from '../sleep-render.js';

/** Sorts the typed rules of the store the chat was saved in; what it prints goes to the session log. */
export async function sortTypedRules(
  root: string,
  tenantId: string,
  logFile: string | null,
): Promise<void> {
  const restore = logFile === null ? undefined : teeStdStreams(logFile);
  try {
    const sorted = await sortNewRules(cliApiContext(root, tenantId));
    for (const line of sortedPairLines(sorted)) console.log(line);
  } finally {
    restore?.();
  }
}
