// The sleep's save of a store's vector graph file, on a fresh grant: no runtime, session or
// worker fence, as a command's own open has.
import {
  saveVectorGraphFile as saveOnGrant,
  type GraphFileOptions,
} from '../../../db/vector-graph-build.js';
import { grantFor } from '../runtime/grant.js';
import { requireGlobalRoot } from '../../../host/agent-homes.js';

/** Builds and saves the store's vector graph file when it is missing or has drifted; never
 * throws. */
export function saveVectorGraphFile(
  hippoRoot: string,
  globalRoot: string,
  opts: GraphFileOptions,
): Promise<void> {
  return saveOnGrant(
    grantFor({ globalRoot: requireGlobalRoot('saveVectorGraphFile', globalRoot) }),
    hippoRoot,
    opts,
  );
}
