// Every rule the person taught this project, for the session-start hook, which cuts the list.
import { isAgentRule } from '../../base/memory/agent-words.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { compareEntryIdentity } from '../../base/rank/compare.js';
import type { Context } from '../types.js';
import type { ContextOptions } from './context-types.js';
import { planContext, sourceOf } from './context-plan.js';
import { ambientAdmission, loadPools } from './context-pools.js';

/** What a user-rules read needs to know of its caller. */
export type UserRulesOptions = Pick<ContextOptions, 'currentProject' | 'currentSessionId'> & {
  /** Also the rules that the agent noted by itself. */
  readonly agentRules?: boolean;
};

/** The tenant's user rules for the current project from the project store and the global store,
 * in the order of saying, each id once; empty when pinned injection is off. Skips the budgeted
 * selection, so this list is never cut; session-rules cuts it at pinnedInject.sessionRulesBudget. */
export async function userRulesGet(
  ctx: Context,
  { agentRules = false, ...opts }: UserRulesOptions,
): Promise<MemoryEntry[]> {
  if (!ctx.config.pinnedInject.enabled) return [];
  const pinned: ContextOptions = { ...opts, pinnedOnly: true, includeRecent: 0 };
  // A user rule has no scope, so no team scope applies here.
  const plan = planContext(ctx, pinned, sourceOf(ctx.store), null);
  const admission = ambientAdmission(pinned, plan, null);
  const pools = await loadPools(ctx, { plan, admission, recallRequest: undefined, left: 0 });

  const rules = new Map<string, MemoryEntry>();
  const keep = (rows: readonly MemoryEntry[], isGlobal: boolean): void => {
    for (const e of rows) {
      const wanted = plan.isUserRule(e, isGlobal) || (agentRules && isAgentRule(e));
      if (wanted && !rules.has(e.id)) rules.set(e.id, e);
    }
  };
  keep(pools.local.entries, plan.primaryIsGlobal);
  keep(pools.global.entries, true);
  return [...rules.values()].sort(
    (a, b) => Date.parse(a.validFrom) - Date.parse(b.validFrom) || compareEntryIdentity(a, b),
  );
}
