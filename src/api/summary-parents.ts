import { DAG_LEVEL, type MemoryEntry } from '../base/memory/entry.js';
import { passesScopeFilterForRecall } from '../base/scope/recall-scope.js';
import { classifyOriginProject } from '../base/scope/project-identity.js';
import type { CallerProject } from './prompt-hook.js';
import { isSuperseded } from '../base/memory/liveness.js';

export function eligibleSummaryParents(
  parents: readonly MemoryEntry[],
  scope: string | undefined,
  own: string | undefined,
  project: CallerProject | undefined,
  grants?: readonly string[],
): MemoryEntry[] {
  return parents.filter(
    (p) =>
      (p.dagLevel ?? 0) === DAG_LEVEL.topic &&
      !isSuperseded(p) &&
      passesScopeFilterForRecall(p.scope ?? null, scope, own, grants) &&
      (!project || classifyOriginProject(p.originProject, project) !== 'cross-project'),
  );
}
