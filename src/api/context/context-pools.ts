// Which rows a context call loads.
import type { RecallSearchArgs } from '../../base/ports/store/recall-writes.js';
import { isRecallOnly, isUserMessage, type MemoryEntry } from '../../base/memory/entry.js';
import type {
  AmbientCandidates,
  AmbientLoadResult,
  ContextCandidateFilter,
  AmbientRecallRequest,
  AmbientRefusal,
  RecentOrigins,
} from '../../base/ports/store/context-reads.js';
import { DEFAULT_SEARCH_CANDIDATE_LIMIT } from '../../base/rank/search-types.js';
import type { SessionHandoff } from '../../base/session/handoff.js';
import {
  classifyOriginProject,
  isSharedCopy,
  projectNames,
} from '../../base/scope/project-identity.js';
import {
  ambientAdmits,
  ambientEnvelopeAdmits,
  isHandoffDigest,
  type AmbientAdmission,
} from '../../base/scope/read-admission.js';
import type { ContextOptions } from './context-types.js';
import type { Context } from '../types.js';
import {
  NO_QUERY,
  globalInReach,
  globalSource,
  type ContextPlan,
  type ContextSource,
} from './context-plan.js';
import { isSuperseded } from '../../base/memory/liveness.js';
import { earlyRead, type EarlyRead } from '../../base/util/early-read.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { duplicateKey } from '../../base/util/same-text.js';

/** The ambient admit rules. */
export interface ContextAdmission {
  /** `admit` as data, for a store to apply. */
  rule: AmbientAdmission;
  admit: (e: MemoryEntry) => boolean;
  /** What the two-store search admits: `admit` without the own-session compaction rule. */
  bothStoresAdmit: (e: MemoryEntry) => boolean;
}

export interface ContextPools {
  local: AmbientLoadResult;
  global: AmbientLoadResult;
}

/** Most rows per store a no-query context reads; past it, ranking sees the strongest by decay. */
const CONTEXT_CANDIDATE_CAP = 2000;
/** The page is sized from the rows the budget can pay for: a memory under this many tokens is
 * rarer than the slack. */
const CONTEXT_PAGE_ROW_TOKENS = 20;
/** Strength also weighs recall count and valence, so the strongest rows by strength sit a few
 * times deeper than their decay rank; the page reads that many times the rows it can return. */
const CONTEXT_PAGE_SLACK = 4;
/** The smallest page, so a tiny budget or limit still ranks a real candidate set. */
const CONTEXT_PAGE_MIN = 200;

/** Rows per store a no-query context reads: the strongest by decay, enough to fill the budget
 * and the limit. */
function contextCandidatePage(left: number, limit: number): number {
  const returnable = Math.min(Math.ceil(Math.max(0, left) / CONTEXT_PAGE_ROW_TOKENS), limit);
  return Math.min(
    CONTEXT_CANDIDATE_CAP,
    Math.max(CONTEXT_PAGE_MIN, Math.ceil(returnable * CONTEXT_PAGE_SLACK)),
  );
}

/** A query reads recall's FTS window from each store; the search's vector arm adds the nearest
 * rows. */
interface ContextQueryWindow {
  query: string;
  exactScope: string | undefined;
  ownScope: string | undefined;
  grants: readonly string[] | undefined;
  project: readonly string[] | undefined;
}

/** The pinned-only branch's recent-N backfill: how many rows, and the origins they may carry. */
interface RecentRequest {
  needed: number;
  origins: RecentOrigins | undefined;
}

/** What one store's ambient read is asked for. `recent`, `admission`, `recall` and `onRefused`
 * apply to the pinned-only branch alone. */
interface LoadAmbientEntriesOptions {
  readonly pinnedOnly: boolean;
  readonly recent: RecentRequest;
  readonly admit: (e: MemoryEntry) => boolean;
  /** `admit` without the delivery observer, so a row checked twice is not refused twice in the
   * ledger. */
  readonly recheck: (e: MemoryEntry) => boolean;
  /** `recheck` as data, which the store applies in the pinned-only load. */
  readonly admission: AmbientAdmission;
  readonly window: ContextCandidateFilter | ContextQueryWindow;
  readonly recall?: AmbientRecallRequest;
  readonly onRefused?: (refusal: AmbientRefusal) => void;
}

type AmbientRead =
  | { readonly kind: 'rows'; readonly rows: readonly MemoryEntry[] }
  | { readonly kind: 'ambient'; readonly loaded: AmbientCandidates };

type PinnedAmbientRequest = Pick<LoadAmbientEntriesOptions, 'recent' | 'admission' | 'recall'>;

async function readPinnedAmbient(
  source: ContextSource,
  tenantId: string,
  { recent, admission, recall }: PinnedAmbientRequest,
): Promise<AmbientRead> {
  const loaded = await source.reads.ambientCandidates(tenantId, {
    recentNeeded: recent.needed,
    admit: admission,
    recall,
    origins: recent.origins,
  });
  return { kind: 'ambient', loaded };
}

async function readAmbient(
  source: ContextSource,
  tenantId: string,
  options: LoadAmbientEntriesOptions,
): Promise<AmbientRead> {
  const { window } = options;
  if (options.pinnedOnly) return readPinnedAmbient(source, tenantId, options);
  const rows =
    'query' in window
      ? await source.store.searchRecallEntries(window.query, searchArgs(tenantId, window))
      : await source.reads.contextCandidates(tenantId, window);
  return { kind: 'rows', rows };
}

/** A context search keeps to the project: public rows would take places in its window. */
function searchArgs(
  tenantId: string,
  window: Extract<LoadAmbientEntriesOptions['window'], { query: string }>,
): RecallSearchArgs {
  return {
    limit: DEFAULT_SEARCH_CANDIDATE_LIMIT,
    tenantId,
    requestedScope: window.exactScope,
    explicitScopeMode: 'exact',
    includeSuperseded: false,
    originProjects: window.project,
    ownScope: window.ownScope,
    grants: window.grants,
    ownProjectOnly: true,
  };
}

function withoutHandoffDigest(read: AmbientRead, rule: AmbientAdmission): AmbientRead {
  if (read.kind === 'rows') return read;
  const { loaded } = read;
  const digest = (e: MemoryEntry): boolean => isHandoffDigest(e, rule);
  const digests = loaded.entries.filter(digest);
  if (digests.length === 0) return read;
  const seen = new Set(loaded.refused.filter((r) => r.reason === 'admission').map((r) => r.id));
  const refused: AmbientRefusal[] = digests
    .filter((e) => !seen.has(e.id))
    .map((e) => ({ id: e.id, reason: 'admission' }));
  const next: AmbientCandidates = {
    ...loaded,
    entries: loaded.entries.filter((e) => !digest(e)),
    refused: [...loaded.refused, ...refused],
  };
  return { kind: 'ambient', loaded: next };
}

function keptAmbient(
  read: AmbientRead,
  tenantId: string,
  { admit, recheck, onRefused }: LoadAmbientEntriesOptions,
): AmbientLoadResult {
  const ownTenant = (e: MemoryEntry): boolean => e.tenantId === tenantId;
  if (read.kind === 'rows') {
    // SHORTCUT: a search filters notes after its limit, so a query matching 200 notes returns fewer rows or none;
    // push it into the search SQL if a store gets there.
    return {
      entries: read.rows.filter((e) => ownTenant(e) && admit(e) && (e.pinned || !isRecallOnly(e))),
    };
  }
  const { loaded } = read;
  if (onRefused) for (const refusal of loaded.refused) onRefused(refusal);
  const entries = loaded.entries.filter((e) => ownTenant(e) && recheck(e));
  return loaded.recall ? { entries, recall: loaded.recall.filter(ownTenant) } : { entries };
}

/** The replaced rules of one store, when its own config has `smallModel.sortPairs` on. */
async function replacedIn(
  ctx: Context,
  reach: Pick<ContextPlan, 'config'> & Pick<ContextSource, 'store'>,
) {
  try {
    if (!reach.config.smallModel.sortPairs) return [];
    return (await reach.store.consolidation?.replacedRules?.(ctx.tenantId)) ?? [];
  } catch (err) {
    // A block with one rule too many is better than no block.
    log.warn(`context: replaced rules stay shown: ${errorMessage(err)}`, errorFields(err));
    return [];
  }
}

/** Tells a typed rule that a newer one replaced. */
export async function replacedTest(
  ctx: Context,
  { local, config, hasLocal, hasGlobal, primaryIsGlobal, currentProject }: ContextPlan,
): Promise<(e: MemoryEntry) => boolean> {
  const rules = [
    ...(hasLocal ? await replacedIn(ctx, { store: local.store, config }) : []),
    ...(hasGlobal && !primaryIsGlobal ? await replacedIn(ctx, globalInReach(ctx)) : []),
  ];
  const ids = new Set(rules.map((rule) => rule.id));
  // Another project's rule in the same words still holds, and the home store can name this project
  // otherwise.
  const said = (e: Pick<MemoryEntry, 'content' | 'originProject'>) => ({
    project: classifyOriginProject(e.originProject, currentProject),
    text: duplicateKey(e.content).replace(/[.!?]+$/, ''),
  });
  const replaced = rules.map(said);
  // Else its copy in the home store brings the rule back, or a saved chat message that holds its words,
  // such as "No: <rule>". A rule that still holds prints from its own row, not from the message.
  const repeats = (e: MemoryEntry): boolean => {
    const message = isUserMessage(e);
    if (replaced.length === 0 || !(message || isSharedCopy(e))) return false;
    const { project, text } = said(e);
    return replaced.some(
      (rule) =>
        rule.project === project && (message ? text.includes(rule.text) : text === rule.text),
    );
  };
  return (e) => ids.has(e.id) || repeats(e);
}

export function ambientAdmission(
  opts: ContextOptions,
  plan: ContextPlan,
  digestHandoff: SessionHandoff | null,
  isReplaced: (e: MemoryEntry) => boolean = () => false,
): ContextAdmission {
  const rule: AmbientAdmission = {
    currentProject: plan.currentProject,
    includeCrossProject: plan.includeCrossProject,
    exactScope: plan.exactScope,
    ownScope: plan.ownScope,
    grants: plan.grants,
    // Inside admit, not after the load, so the loader's window widens past a session's own items.
    ownSessionId: opts.currentSessionId || undefined,
    ownNotesOut: plan.pinnedOnly,
    handoffSessionId:
      digestHandoff?.evidence?.derivedFrom === 'transcript' ? digestHandoff.sessionId : undefined,
    // Only the hook block's pinned-only reads drop tags; a search or plain context read keeps them.
    excludeTags: plan.pinnedOnly ? plan.config.pinnedInject.excludeTags : undefined,
  };
  const admit = (e: MemoryEntry): boolean => !isReplaced(e) && ambientAdmits(e, rule);
  // The two-store search has always ranked a session's own compaction items; only the local search
  // drops them.
  const bothStoresAdmit = (e: MemoryEntry): boolean =>
    !isReplaced(e) && !isSuperseded(e) && ambientEnvelopeAdmits(e, rule);
  return { rule, admit, bothStoresAdmit };
}

/**
 * Origins the recent backfill may read past its first window; on a shared store, only the caller's
 * own project rows.
 */
function recentOrigins(
  plan: ContextPlan,
  project: ContextPlan['originProject'],
): RecentOrigins | undefined {
  if (plan.sharedStore) {
    return { names: projectNames(plan.currentProject).filter((n) => n !== ''), userGlobal: false };
  }
  return project && { names: project, userGlobal: true };
}

interface LoadPoolsOptions {
  readonly plan: ContextPlan;
  readonly admission: ContextAdmission;
  readonly recallRequest: AmbientRecallRequest | undefined;
  readonly left: number;
  readonly earlyGlobal?: EarlyRead<AmbientRead>;
}

type NamedRead = Pick<LoadAmbientEntriesOptions, 'recent' | 'admission' | 'recall'>;

/** What a pinned-only read asks of the global store: the local read's request, under the names that
 * store knows the project by. */
function globalNamed(
  plan: ContextPlan,
  rule: AmbientAdmission,
  recall: AmbientRecallRequest | undefined,
): NamedRead {
  const origins = recentOrigins(plan, plan.globalOrigin);
  return {
    recent: { needed: plan.includeRecent, origins },
    admission: { ...rule, currentProject: plan.projectIn(true) },
    recall: recall && { ...recall, originProjects: plan.globalOrigin },
  };
}

export function earlyGlobalRead(
  ctx: Context,
  opts: ContextOptions,
  plan: ContextPlan,
  recall: AmbientRecallRequest | undefined,
): EarlyRead<AmbientRead> | undefined {
  const early =
    plan.pinnedOnly && plan.includeRecent < 1 && plan.hasGlobal && !plan.primaryIsGlobal;
  if (!early) return undefined;
  const { rule } = ambientAdmission(opts, plan, null);
  const request = globalNamed(plan, rule, recall);
  return earlyRead(readPinnedAmbient(globalSource(ctx), ctx.tenantId, request));
}

export async function loadPools(
  ctx: Context,
  { plan, admission, recallRequest, left, earlyGlobal }: LoadPoolsOptions,
): Promise<ContextPools> {
  const { obs, pinnedOnly, primaryIsGlobal, hasGlobal } = plan;
  const recent = {
    needed: plan.includeRecent,
    origins: recentOrigins(plan, plan.originProject),
  };
  const searches = plan.query !== NO_QUERY && !pinnedOnly;
  const searchesBoth = searches && hasGlobal && !primaryIsGlobal;
  const poolAdmit = searchesBoth ? admission.bothStoresAdmit : admission.admit;
  const loadAdmit = obs ? obs.watchAdmit(poolAdmit) : poolAdmit;
  const window = candidateWindow(plan, searches, left);
  const globalWindow = { ...window, project: plan.globalOrigin };
  // Tenant-scoped loads: never resolveTenantId({}) here.
  const read = {
    pinnedOnly,
    recent,
    admit: loadAdmit,
    recheck: poolAdmit,
    admission: admission.rule,
    window,
    recall: recallRequest,
  };
  const localRead = { ...read, onRefused: refusalReporter(plan, primaryIsGlobal) };
  const globalRead = {
    ...read,
    ...globalNamed(plan, admission.rule, recallRequest),
    window: globalWindow,
    onRefused: refusalReporter(plan, true),
  };
  const localPending = plan.hasLocal ? readAmbient(plan.local, ctx.tenantId, localRead) : undefined;
  const globalPending =
    hasGlobal && !primaryIsGlobal
      ? (earlyGlobal ?? earlyRead(readAmbient(globalSource(ctx), ctx.tenantId, globalRead)))
      : undefined;
  const local = await keptOrEmpty(localPending, ctx.tenantId, localRead);
  const globalTaken = globalPending
    ?.take()
    .then((read) => withoutHandoffDigest(read, admission.rule));
  const global = await keptOrEmpty(globalTaken, ctx.tenantId, globalRead);
  return { local, global };
}

async function keptOrEmpty(
  pending: Promise<AmbientRead> | undefined,
  tenantId: string,
  options: LoadAmbientEntriesOptions,
): Promise<AmbientLoadResult> {
  return pending === undefined ? { entries: [] } : keptAmbient(await pending, tenantId, options);
}

/** The tokens of the user-rule heading: nothing unless a loaded row prints under it. SHORTCUT: paid
 * when the pool holds a user rule, even if the ranking then leaves it out; one heading of slack. */
export function userRuleReserve(plan: ContextPlan, pools: ContextPools): number {
  const { cost } = plan;
  const held =
    pools.local.entries.some((e) => plan.isUserRule(e, plan.primaryIsGlobal)) ||
    pools.global.entries.some((e) => plan.isUserRule(e, true));
  if (!cost || !held) return 0;
  // The headings are priced apart, so the two totals differ by the user-rule heading alone.
  const can = { cross: false, promptRecall: false, ambient: false };
  return cost.fixed(0, { ...can, userRule: true }) - cost.fixed(0, { ...can, userRule: false });
}

// With prompt recall on, eligibility reports a row the quality floor drops.
function refusalReporter(
  plan: ContextPlan,
  isGlobal: boolean,
): ((refusal: AmbientRefusal) => void) | undefined {
  const { obs } = plan;
  return (
    obs &&
    ((r) => {
      if (r.reason === 'admission') obs.filtered(r.id);
      else if (!plan.promptRecallPending) obs.qualityDropped(r.id, isGlobal);
    })
  );
}

// The window's predicates are ones admit applies anyway, so below the cap the admitted rows are
// unchanged.
function candidateWindow(
  plan: ContextPlan,
  searches: boolean,
  left: number,
): ContextCandidateFilter | ContextQueryWindow {
  const { exactScope, ownScope, grants } = plan;
  return searches
    ? { query: plan.query, exactScope, ownScope, grants, project: plan.originProject }
    : {
        exactScope,
        ownScope,
        grants,
        project: plan.originProject,
        cap: contextCandidatePage(left, plan.limit),
        now: plan.now,
      };
}
