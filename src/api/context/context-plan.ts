// Which stores a context call reaches and what it may spend.
import type { StrengthModel } from '../../base/memory/strength.js';
import type { EvalSwitches } from '../../base/memory/eval-switches.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import type { ContextReads, RequiredStore, StoreWith } from '../../base/ports/store.js';
import type { HippoConfig } from '../../base/config/config.js';
import type { ProjectRef } from '../../base/scope/project-identity.js';
import type { DeliveryObserver } from '../delivery/delivery-recorder.js';
import type { ContextCost, ContextOptions } from './context-types.js';
import { estimateTokens } from '../../base/util/token-text.js';
import { shownText } from '../../base/memory/lead-in.js';
import { inPrompt } from '../../base/util/beside-line.js';
import { BadRequestError } from '../../base/errors/api-errors.js';
import { log } from '../../base/util/log.js';
import {
  classifyOriginProject,
  inGlobalStore,
  projectId,
  projectNames,
} from '../../base/scope/project-identity.js';
import { DEFAULT_CONFIG } from '../../base/config/config.js';
import { promptSearchTerms } from '../../base/rank/prompt-recall.js';
import { personalScopeOf } from '../../base/scope/recall-scope.js';
import { isUserRule } from './user-rule.js';
import { finiteOr } from '../../domain/context/select-policy.js';
import { type Context, type ContextReach, type GlobalInReach, strengthOf } from '../types.js';
import type { AmbientRecallRequest } from '../../base/ports/store/context-reads.js';

/** One store contextGet reads rows from: its base search and its context reads. */
export interface ContextSource {
  /** Sessions is read only for the unfinished handoff, where its absence means none. */
  readonly store: StoreWith<never, 'sessions'>;
  readonly reads: ContextReads;
}

/** What contextGet resolved from opts and config before it read a row. */
export interface ContextPlan {
  /** The served store, else hippo.db under the root. */
  local: ContextSource;
  pinnedOnly: boolean;
  limit: number;
  includeRecent: number;
  activeScope: string;
  exactScope: string | undefined;
  /** The caller's personal scope, from its authenticated owner; the default deny admits it. */
  ownScope: string | undefined;
  /** The project's team scope, the one grant a context read admits. */
  grants: readonly string[] | undefined;
  query: string;
  hasLocal: boolean;
  hasGlobal: boolean;
  globalRoot: string;
  primaryIsGlobal: boolean;
  hasLocalTaskState: boolean;
  sharedStore: boolean;
  config: HippoConfig;
  currentProject: ProjectRef;
  /** The project as the store that holds a row knows it. */
  projectIn: (isGlobal: boolean) => ProjectRef;
  includeCrossProject: boolean;
  originProject: readonly string[] | undefined;
  /** The names the global store's rows are read under; undefined reads every project's. */
  globalOrigin: readonly string[] | undefined;
  promptRecallPending: boolean;
  cost: ContextCost | undefined;
  price: (entry: MemoryEntry, isGlobal: boolean, promptRecall?: boolean) => number;
  /** Whether a row prints as the person's own rule for this caller. */
  isUserRule: (entry: MemoryEntry, isGlobal: boolean) => boolean;
  obs: DeliveryObserver | undefined;
  /** The instant the whole read scores strength at, by the model its Context runs under. */
  now: Date;
  strength: StrengthModel;
  /** The rank switches the root runs under; absent, production ranking. */
  switches: EvalSwitches | undefined;
}

/** The operator's global store, which planContext proved present before it set hasGlobal. */
export function globalStoreInReach(ctx: Context): RequiredStore {
  return globalInReach(ctx).store;
}

export function globalInReach(ctx: Context): GlobalInReach {
  const global = ctx.reach?.global;
  if (global === undefined) throw new Error('hasGlobal without a global store in reach');
  return global;
}

// The plan's query when the caller gave none: context then ranks by strength instead of searching.
export const NO_QUERY = '*';

/** A store's base search and context reads, both required on the port. */
export function sourceOf(store: StoreWith<never, 'sessions'>): ContextSource {
  return { store, reads: store.contextReads };
}

/** Which stores this read can draw on, and what kind the primary one is. */
function storesInReach(ctx: Context, opts: ContextOptions) {
  // No reach means an integrator's own store: one project, no global store beside it.
  const reach: ContextReach = ctx.reach ?? {
    hasLocal: true,
    isGlobal: false,
    shared: ctx.config.sharedStore,
  };
  // The store's own flag counts too, so no surface can read a shared store as its owner.
  const sharedStore = opts.sharedStore === true || reach.shared;
  // A store serving many people is not its operator's, so the operator's own global store stays
  // out; the root sets `global` only beside hippo.db.
  const hasGlobal = !sharedStore && reach.global !== undefined;
  // Global memories do not establish a project boundary for task state.
  return {
    hasLocal: reach.hasLocal,
    globalRoot: reach.global?.root ?? '',
    sharedStore,
    hasGlobal,
    primaryIsGlobal: reach.isGlobal,
  };
}

export function globalSource(ctx: Context): ContextSource {
  return sourceOf(globalStoreInReach(ctx));
}

/** Prices one entry against the budget: the caller's cost model when it gave one, else a token
 * estimate. */
function entryPricer(
  cost: ContextOptions['cost'],
  projectIn: ContextPlan['projectIn'],
  userRule: ContextPlan['isUserRule'],
): ContextPlan['price'] {
  return (row: MemoryEntry, isGlobal: boolean, promptRecall?: boolean): number => {
    const entry = inPrompt(row);
    return cost
      ? cost.entry({
          entry,
          isGlobal,
          promptRecall,
          origin: entry.originProject ?? null,
          category: classifyOriginProject(entry.originProject, projectIn(isGlobal)),
          userRule: userRule(entry, isGlobal),
        })
      : estimateTokens(shownText(entry));
  };
}

type StoreReach = ReturnType<typeof storesInReach>;

function reachFields(
  reach: StoreReach,
): Pick<
  ContextPlan,
  'hasLocal' | 'hasGlobal' | 'globalRoot' | 'primaryIsGlobal' | 'hasLocalTaskState' | 'sharedStore'
> {
  return {
    hasLocal: reach.hasLocal,
    hasGlobal: reach.hasGlobal,
    globalRoot: reach.globalRoot,
    primaryIsGlobal: reach.primaryIsGlobal,
    hasLocalTaskState: reach.hasLocal && !reach.primaryIsGlobal,
    sharedStore: reach.sharedStore,
  };
}

// opts.scope is only the tag boost, opts.exactScope the envelope request; other-project memories
// are excluded unless the caller asks for them (crossProject) or isolation is disabled.
export function readsCrossProject(
  ctx: Context,
  opts: Pick<ContextOptions, 'crossProject' | 'currentProject'>,
  sharedStore: boolean,
): boolean {
  const isolationEnabled = ctx.config.contextProjectIsolation !== false;
  // A caller with no project reads every row as its own; on a shared store those rows are other
  // people's.
  if (sharedStore && projectId(opts.currentProject).trim() === '') {
    throw new BadRequestError("a shared store needs the caller's project");
  }
  // A laptop config copied onto a team store must not open every member's rows to every prompt.
  if (sharedStore && !isolationEnabled) {
    log.once(
      'context-isolation-ignored',
      'warn',
      '"contextProjectIsolation": false is ignored on a shared store; a read opts in with cross_project.',
    );
  }
  return opts.crossProject === true || (!isolationEnabled && !sharedStore);
}

/** The project under the names that count in the folder's own store and in the global one. */
function projectByStore(
  project: ProjectRef,
  reach: Pick<ReturnType<typeof storesInReach>, 'sharedStore' | 'primaryIsGlobal'>,
): ContextPlan['projectIn'] {
  // A shared store's caller names its project itself, so only a folder's names are cut.
  const inGlobal = reach.sharedStore ? project : inGlobalStore(project);
  return (isGlobal) => (isGlobal || reach.primaryIsGlobal ? inGlobal : project);
}

export function planContext(
  ctx: Context,
  opts: ContextOptions,
  local: ContextSource,
  home: string | null,
): ContextPlan {
  const pinnedOnly = opts.pinnedOnly === true;
  const reach = storesInReach(ctx, opts);
  const query = (opts.q ?? '').trim() || NO_QUERY;
  const config = ctx.config;
  const projectIn = projectByStore(opts.currentProject, reach);
  const currentProject = projectIn(false);
  const includeCrossProject = readsCrossProject(ctx, opts, reach.sharedStore);
  const everyProject = includeCrossProject || projectId(currentProject) === '';
  // Decided before the ambient loads so the pinned-only FTS candidate query can share their
  // connection. A blank prompt counts as a prompt with no matches, so its pinned block is the same.
  const promptRecallPending =
    pinnedOnly && opts.prompt !== undefined && config.pinnedInject.promptRecall === true;
  const cost = opts.cost;
  const userRule: ContextPlan['isUserRule'] = (entry, isGlobal) =>
    isUserRule(entry, { tenantId: ctx.tenantId, project: projectIn(isGlobal), isGlobal });
  const price = entryPricer(cost, projectIn, userRule);
  return {
    local,
    pinnedOnly,
    limit: opts.limit ?? Number.POSITIVE_INFINITY,
    includeRecent: opts.includeRecent ?? 0,
    activeScope: opts.scope ?? '',
    exactScope: opts.exactScope || undefined,
    ownScope: personalScopeOf(ctx.actor) ?? undefined,
    // Never the actor's own grants: one such read would tie the session to another scope.
    grants: home === null ? undefined : [home],
    query,
    ...reachFields(reach),
    config,
    currentProject,
    projectIn,
    includeCrossProject,
    originProject: everyProject ? undefined : projectNames(currentProject),
    globalOrigin: everyProject ? undefined : projectNames(projectIn(true)),
    promptRecallPending,
    cost,
    price,
    isUserRule: userRule,
    obs: opts.deliveryObserver,
    now: ctx.infra.clock(),
    strength: strengthOf(ctx),
    switches: ctx.infra.evalSwitches,
  };
}

/** The prompt-recall candidate request the ambient loads carry, when the prompt has any terms. */
export function promptRecallRequest(
  opts: ContextOptions,
  plan: ContextPlan,
): AmbientRecallRequest | undefined {
  const { pinnedInject } = plan.config;
  // Optional: a config built in code before this key existed has none, and reads as no list.
  const excludeTags = pinnedInject.excludeTags ?? [];
  const promptRecallTerms =
    plan.promptRecallPending && pinnedInject.enabled ? promptSearchTerms(opts.prompt ?? '') : [];
  return promptRecallTerms.length > 0
    ? {
        terms: promptRecallTerms,
        limit: Math.floor(
          finiteOr(pinnedInject.promptRecallCandidates, {
            fallback: DEFAULT_CONFIG.pinnedInject.promptRecallCandidates,
            min: 1,
          }),
        ),
        ownScope: plan.ownScope,
        grants: plan.grants,
        ...(excludeTags.length > 0 && { excludeTags }),
        originProjects: plan.originProject,
      }
    : undefined;
}

/** Reports the block's facts to the observer and returns the budget left after the fixed
 * headers. */
export function openBlockBudget(plan: ContextPlan, opts: ContextOptions, budget: number): number {
  const { config, cost, obs, pinnedOnly, promptRecallPending } = plan;
  const blockBudget = pinnedOnly && opts.budget === undefined ? config.pinnedInject.budget : budget;
  obs?.facts({
    projectName: projectId(plan.currentProject),
    budgetTokens: blockBudget,
    promptRecall: promptRecallPending,
  });
  if (pinnedOnly && !config.pinnedInject.enabled) obs?.disabled();
  if (!pinnedOnly) obs?.queried(plan.query);
  return cost
    ? Math.max(
        0,
        blockBudget -
          cost.fixed(blockBudget, {
            cross: plan.includeCrossProject,
            promptRecall: promptRecallPending,
            ambient: !pinnedOnly && config.ambient.enabled,
            // Unknown until the rows load; userRuleReserve pays it then.
            userRule: false,
          }),
      )
    : blockBudget;
}
