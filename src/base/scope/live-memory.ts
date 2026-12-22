// Here, not in base/memory, since it is one of the scope rules recall reads by.
import { isSuperseded } from '../memory/liveness.js';
import { isQuarantineScope } from './recall-scope.js';

/** True for a live memory: not superseded, kind raw or distilled, and not in a quarantine scope. */
export function isLiveMemory(entry: {
  readonly supersededBy?: string | null;
  readonly kind: string;
  readonly scope: string | null;
}): boolean {
  return (
    !isSuperseded(entry) &&
    (entry.kind === 'raw' || entry.kind === 'distilled') &&
    !isQuarantineScope(entry.scope)
  );
}
