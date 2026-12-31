// Ambient context injection: contextGet, the selection it drives and the retrieval it records.
import type { TaskSnapshot } from '../../base/ports/store/sessions.js';
import { markRetrieved, type MemoryEntry } from '../../base/memory/entry.js';
import { answerKey, dropHeldCopies } from '../../base/util/same-text.js';
import { isStoreBusy, rethrowIfStoreBlocked } from '../../base/util/store-blocked.js';
import { isRestrictedScope } from '../../base/scope/recall-scope.js';
import { rethrowIfRequestExpired } from '../../base/errors/http-errors.js';
import { errorMessage, log, errorFields } from '../../base/util/log.js';
import { classifyOriginProject, projectNames } from '../../base/scope/project-identity.js';
import {
  addAmbientTallies,
  ambientStateFromTallies,
  type AmbientState,
  type AmbientTallies,
} from '../../base/memory/ambient.js';
import { assertScopeRequestAllowed } from '../../base/scope/recall-scope.js';
import { selectPinned, selectStrongest, type PromptRankInput } from './context-select.js';
import { selectBySearch } from './context-search.js';
import type { MeaningRecallOptions } from './context-meaning.js';
import type { ContextOptions, ContextResult, ContextResultEntry } from './context-types.js';
import { callerOf, strengthenOf } from '../recall/finish.js';
import { keepShownIds } from '../recall/last-recalled.js';
import { readOnlyOf, type Context, type ContextWith } from '../types.js';
import { notePrivateRead, noteProjectHome, notesBehind } from '../private-reads.js';
import type { LastRecallWrites, RecallTraceInput } from '../../base/ports/store/recall-writes.js';
import {
  NO_QUERY,
  type ContextPlan,
  type ContextSource,
  sourceOf,
  globalSource,
  planContext,
  promptRecallRequest,
  openBlockBudget,
} from './context-plan.js';
import { ambientAdmission, earlyGlobalRead, loadPools, userRuleReserve } from './context-pools.js';
import { type TaskSections, loadTaskSections, pointerModes } from './context-task-state.js';
import { DEFAULT_CONTEXT_BUDGET } from '../../base/util/limits.js';

export { DEFAULT_CONTEXT_BUDGET };

/** Assembles a budget-bounded, tenant-scoped context bundle and keeps its ids as the client's
 * last shown list. */
export async function contextGet(ctx: Context, opts: ContextOptions): Promise<ContextResult> {
  const result = await assembleContext(ctx, opts);
  keepShownIds(
    ctx,
    result.entries.map((r) => r.entry.id),
  );
  return result;
}

/** contextGet without the shown list, for the prompt hook, whose block is no answer an outcome
 * should land on; mutates `last_retrieval_ids` and emits a 'recall' audit row for non-pinned,
 * non-'*' queries. Returns an empty result when there are no memories, snapshot, handoff or
 * recent events. */
export async function assembleContext(ctx: Context, opts: ContextOptions): Promise<ContextResult> {
  const budget = opts.budget ?? DEFAULT_CONTEXT_BUDGET;
  assertScopeRequestAllowed(ctx.actor, opts.exactScope);
  if (budget <= 0) return { entries: [], tokens: 0 };

  const plan = await notedPlan(ctx, opts);
  const recallRequest = promptRecallRequest(opts, plan);
  const earlyGlobal = earlyGlobalRead(ctx, opts, plan, recallRequest);
  const sections = await loadTaskSections(ctx, opts, plan, openBlockBudget(plan, opts, budget));
  const admission = ambientAdmission(opts, plan, sections.shownHandoff ?? sections.omittedHandoff);
  const pools = await loadPools(ctx, {
    plan,
    admission,
    recallRequest,
    left: sections.left,
    earlyGlobal,
  });
  const noSections =
    !sections.shownSnapshot && !sections.shownHandoff && sections.shownEvents.length === 0;
  const guess = await pinsBesideGuess(ctx, { opts, plan, pools, admission }, sections.left);
  if (guess.pins.length === 0 && nothingToInject(plan, pools, noSections)) {
    return { entries: [], tokens: 0 };
  }

  const picked = await pickRows(ctx, { opts, plan, ...guess }, guess.left);
  if (picked === null) return { entries: [], tokens: 0 };

  const { items, tokens } = finalizeSelection([...guess.pins, ...picked], plan);
  const held = await noteOrHold(ctx, items, sections, plan.grants);
  if (held) return held;
  if (items.length === 0 && noSections) {
    // An empty query result is the coverage-gap signal, so it is traced; pinned-only writes nothing.
    if (!plan.pinnedOnly && !readOnlyOf(ctx)) await traceEmptyContext(ctx, opts, plan);
    return { entries: [], tokens: 0 };
  }

  // pinnedOnly is the UserPromptSubmit hot path: read-only so pinned memories don't inflate
  // retrieval_count or extend half_life every turn.
  const recorded = plan.pinnedOnly
    ? { items, ambientState: undefined }
    : await recordRetrieval(ctx, {
        opts,
        plan,
        selected: items,
        activeSnapshot: sections.activeSnapshot,
      });
  return contextResult(recorded, tokens, sections);
}

/** How many pins the prompt hook's budget leaves out of every prompt. Reads only. */
export async function pinsLeftOut(
  ctx: Context,
  who: Pick<ContextOptions, 'currentProject' | 'cost'>,
): Promise<number> {
  // A blank prompt holds back the prompt-recall share, as any prompt does.
  const opts = { ...who, pinnedOnly: true, prompt: '', budget: DEFAULT_CONTEXT_BUDGET };
  const plan = planContext(ctx, opts, sourceOf(ctx.store), null);
  const admission = ambientAdmission(opts, plan, null);
  const budget = openBlockBudget(plan, opts, opts.budget);
  const { reserve, fitting } = await readPins(ctx, { opts, plan, admission }, budget);
  return fitting(Number.MAX_SAFE_INTEGER).length - fitting(Math.max(0, budget - reserve)).length;
}

/** The pins a pinned-only `plan` shows at a budget, and the tokens their heading takes. */
async function readPins(
  ctx: Context,
  { opts, plan, admission }: Omit<MeaningRecallOptions, 'pools'>,
  left: number,
) {
  const request = { plan, admission, recallRequest: undefined, left, earlyGlobal: undefined };
  const pools = await loadPools(ctx, request);
  return {
    reserve: userRuleReserve(plan, pools),
    fitting: (budget: number): ContextResultEntry[] =>
      selectPinned({ opts, plan, left: budget, pools, admission, scores: null }) ?? [],
  };
}

/** The pins to show before the matches of a guessed topic, and what the search has left: its
 * tokens, and its rows without those pins. */
async function pinsBesideGuess(
  ctx: Context,
  { opts, plan, pools, admission }: MeaningRecallOptions,
  left: number,
) {
  const reserve = userRuleReserve(plan, pools);
  if (!opts.guessedTopic || plan.pinnedOnly || plan.query === NO_QUERY) {
    return { pins: [], left: Math.max(0, left - reserve), pools, admission };
  }
  // The blank prompt holds back the prompt-recall share, so the pins leave room for a match.
  const blank = { ...plan, pinnedOnly: true, includeRecent: 0, promptRecallPending: true };
  const read = await readPins(ctx, { opts: { ...opts, prompt: '' }, plan: blank, admission }, left);
  const room = Math.max(0, left - Math.max(reserve, read.reserve));
  const pins = read.fitting(room);
  const shown = new Set(pins.map((r) => answerKey(r.entry)));
  const unshown = (e: MemoryEntry): boolean => !shown.has(answerKey(e));
  const rest = (pool: AmbientPools['local']) => ({ entries: pool.entries.filter(unshown) });
  return {
    pins,
    left: room - sumTokens(pins),
    pools: { local: rest(pools.local), global: rest(pools.global) },
    admission: {
      ...admission,
      admit: (e: MemoryEntry) => unshown(e) && admission.admit(e),
      bothStoresAdmit: (e: MemoryEntry) => unshown(e) && admission.bothStoresAdmit(e),
    },
  };
}

/** The rows `plan` asks for: the pinned block, the strongest, or the matches of a query. */
async function pickRows(
  ctx: Context,
  options: MeaningRecallOptions,
  left: number,
): Promise<ContextResultEntry[] | null> {
  const { plan, pools } = options;
  if (plan.pinnedOnly) return pickPinned(ctx, options, left);
  if (plan.query === NO_QUERY) return selectStrongest(plan, left, pools);
  return selectBySearch(ctx, { ...options, left });
}

async function pickPinned(ctx: Context, options: MeaningRecallOptions, left: number) {
  const input = { ...options, ...(await byMeaning(ctx, options)) };
  return selectPinned({ ...input, left, marks: await checkedMarks(ctx, input) });
}

// Loaded on demand: only the CLI prompt hook sets a load time, and every other start stays light.
async function byMeaning(ctx: Context, options: MeaningRecallOptions) {
  const off = options.plan.config.embeddings.enabled === false;
  if (off || options.opts.loadModelBy === undefined) return { pools: options.pools, scores: null };
  const { meaningRecall } = await import('./context-meaning.js');
  return meaningRecall(ctx, options);
}

// Loaded on demand too: only a prompt hook sets a time to ask by.
async function checkedMarks(ctx: Context, input: PromptRankInput) {
  const { llm } = ctx.infra;
  const { askModelBy } = input.opts;
  if (askModelBy === undefined || llm === undefined) return undefined;
  if (!input.plan.config.smallModel.checkRecall) return undefined;
  const { noteMarks } = await import('./context-check.js');
  return noteMarks(llm, input, askModelBy);
}

async function notedPlan(ctx: Context, opts: ContextOptions): Promise<ContextPlan> {
  // The session now holds talk of this project. A read of one named scope shows no team row.
  const home = opts.exactScope ? null : await noteProjectHome(ctx, opts.currentProject);
  return planContext(ctx, opts, sourceOf(ctx.store), home);
}

/** Records what the block shows. Under a held lock: the block of rows that need no record, or a throw. */
async function noteOrHold(
  ctx: Context,
  items: readonly ContextResultEntry[],
  sections: TaskSections,
  grants: ContextPlan['grants'],
): Promise<ContextResult | null> {
  try {
    await noteShownContext(ctx, items, sections, grants);
    return null;
  } catch (error) {
    const { shownSnapshot, shownHandoff, shownEvents } = sections;
    if (!isStoreBusy(error) || shownSnapshot || shownHandoff || shownEvents.length > 0) throw error;
    const open = items.filter(({ entry: { scope = null } }) => {
      return !isRestrictedScope(scope) || grants?.some((home) => home === scope) === true;
    });
    return contextResult({ items: open, ambientState: undefined }, sumTokens(open), sections);
  }
}

// Call before the trace and the strengthen, so a read that cannot record leaves no trace of rows.
async function noteShownContext(
  ctx: Context,
  items: readonly ContextResultEntry[],
  { shownSnapshot, shownHandoff, shownEvents }: TaskSections,
  grants: ContextPlan['grants'],
): Promise<void> {
  const shown = [
    ...items.map((i) => i.entry),
    ...[shownSnapshot, shownHandoff].flatMap((s) => s ?? []),
    ...shownEvents,
    ...(await notesBehind(ctx, [shownSnapshot, shownHandoff])),
  ];
  // The home is marked already, so a prompt that shows a team row writes no second time.
  return notePrivateRead(
    ctx,
    shown.filter((r) => !grants?.some((home) => r.scope === home)),
  );
}

function contextResult(
  recorded: RecordedRetrieval,
  tokens: number,
  sections: TaskSections,
): ContextResult {
  return {
    entries: recorded.items,
    tokens,
    activeSnapshot: sections.shownSnapshot ?? undefined,
    sessionHandoff: sections.shownHandoff ?? undefined,
    ...pointerModes(sections),
    recentEvents: sections.shownEvents.length > 0 ? sections.shownEvents : undefined,
    ambientState: recorded.ambientState,
  };
}

type AmbientPools = Awaited<ReturnType<typeof loadPools>>;

function nothingToInject(plan: ContextPlan, pools: AmbientPools, noSections: boolean): boolean {
  return (
    !plan.promptRecallPending &&
    pools.local.entries.length === 0 &&
    pools.global.entries.length === 0 &&
    noSections
  );
}

interface FinalSelection {
  items: ContextResultEntry[];
  tokens: number;
}

const sumTokens = (rows: readonly ContextResultEntry[]): number =>
  rows.reduce((sum, r) => sum + r.tokens, 0);

/** The `limit` cut, then the held-copy drop, then each entry's origin annotation. */
function finalizeSelection(picked: ContextResultEntry[], plan: ContextPlan): FinalSelection {
  const { obs } = plan;
  offerRanked(picked, plan);
  let selected = picked;
  if (plan.limit < selected.length) {
    const cut = selected.slice(0, plan.limit);
    obs?.dropMissing(
      selected.map((r) => r.entry),
      cut.map((r) => r.entry),
      'limit',
      'limit',
    );
    selected = cut;
  }
  // After the last cut, so a merged row that was cut hides nothing.
  const heldDropped = dropHeldCopies(selected, (r) => r.entry);
  obs?.dropMissing(
    selected.map((r) => r.entry),
    heldDropped.map((r) => r.entry),
    'limit',
    'duplicate',
  );
  selected = heldDropped;
  const tokens = sumTokens(selected);

  // Every returned entry carries its origin and how it relates to the active project, so renderers
  // can mark cross-project rows.
  selected = selected.map((r) => ({
    ...r,
    origin: r.entry.originProject ?? null,
    category: classifyOriginProject(r.entry.originProject, plan.projectIn(r.isGlobal === true)),
  }));
  obs?.selected(selected);
  return { items: selected, tokens };
}

// Ranking reports nothing itself, so its results are offered here and the cuts after can name
// what they drop.
function offerRanked(picked: ContextResultEntry[], plan: ContextPlan): void {
  const { obs } = plan;
  if (plan.pinnedOnly || !obs) return;
  const pool = plan.query === NO_QUERY ? 'strength' : 'search';
  obs.offer(
    picked.filter((r) => r.isGlobal !== true).map((r) => r.entry),
    false,
    pool,
  );
  obs.offer(
    picked.filter((r) => r.isGlobal === true).map((r) => r.entry),
    true,
    pool,
  );
}

// Never touches the index, so it cannot desync last_retrieval_ids from last_trace_id.
async function traceEmptyContext(
  ctx: Context,
  opts: ContextOptions,
  plan: ContextPlan,
): Promise<void> {
  // No snapshot in this branch, so the caller's own id is the only session to stamp.
  const trace: RecallTraceInput = {
    tenantId: ctx.tenantId,
    sessionId: opts.currentSessionId || null,
    actor: callerOf(ctx).actor,
    pipeline: 'context',
    query: plan.query,
    explainMode: false,
    results: [],
  };
  try {
    await ctx.store.finishRecall({ goalLog: [], audit: [], trace });
  } catch (error) {
    rethrowIfStoreBlocked(error);
    rethrowIfRequestExpired(error);
    log.error(`recall trace write failed: ${errorMessage(error)}`, errorFields(error));
  }
}

interface RecordedRetrieval {
  items: ContextResultEntry[];
  ambientState: AmbientState | undefined;
}

interface RecordRetrievalOptions {
  readonly opts: ContextOptions;
  readonly plan: ContextPlan;
  readonly selected: ContextResultEntry[];
  readonly activeSnapshot: TaskSnapshot | null;
}

/** A store in a folder that cannot be written refuses these rows, and the reply still goes out. */
async function saveRetrieval(
  { store }: ContextWith<never, 'lastRecall'>,
  plan: ContextPlan,
  writes: LastRecallWrites,
): Promise<void> {
  try {
    // The last recall feeds only outcomeForLastRecall, so a store that keeps none still finishes the
    // recall without one.
    const traceId = store.lastRecall
      ? await store.lastRecall.finishRecall(writes, plan.hasGlobal ? plan.globalRoot : undefined)
      : await store.finishRecall(writes).then(() => null);
    plan.obs?.traced(traceId);
    await store.bumpRecallStats(writes.strengthen.ids.length);
  } catch (error) {
    rethrowIfStoreBlocked(error);
    rethrowIfRequestExpired(error);
    if (isStoreBusy(error)) throw error;
    log.error(`context record write failed: ${errorMessage(error)}`, errorFields(error));
  }
}

/** Strengthens and marks the returned rows, then writes the trace and index together. */
async function recordRetrieval(
  ctx: ContextWith<never, 'lastRecall'>,
  { opts, plan, selected, activeSnapshot }: RecordRetrievalOptions,
): Promise<RecordedRetrieval> {
  const toUpdate = selected.map((s) => s.entry);
  const updatedEntries = markRetrieved(toUpdate, plan.now, plan.strength);
  const retrievedIds = updatedEntries.map((u) => u.id);
  const trace: RecallTraceInput = {
    tenantId: ctx.tenantId,
    sessionId: opts.currentSessionId || activeSnapshot?.sessionId || null,
    actor: callerOf(ctx).actor,
    pipeline: 'context',
    query: plan.query,
    explainMode: false,
    results: selected.map((s) => ({
      memoryId: s.entry.id,
      score: s.score,
    })),
  };
  const writes = { goalLog: [], audit: [], trace, strengthen: strengthenOf(ctx, retrievedIds) };
  // A read-only store keeps its rows; the reply still shows them as this retrieval left them.
  if (!readOnlyOf(ctx)) await saveRetrieval(ctx, plan, writes);

  // Replace selectedItems entries with markRetrieved-updated copies so the returned ContextResult
  // reflects post-recall state.
  const items = selected.map((s) => ({
    ...s,
    entry: updatedEntries.find((u) => u.id === s.entry.id) ?? s.entry,
  }));

  // Read after strengthenRetrieved commits, so the rows just retrieved count at their new strength.
  return {
    items,
    ambientState: plan.config.ambient.enabled ? await readAmbientState(ctx, plan) : undefined,
  };
}

async function readAmbientState(
  ctx: Context,
  plan: ContextPlan,
): Promise<AmbientState | undefined> {
  const { exactScope, ownScope, grants, now } = plan;
  const tally = (
    reads: ContextSource['reads'],
    project: ContextPlan['originProject'],
    isGlobal: boolean,
  ) =>
    reads.ambientTallies(ctx.tenantId, {
      exactScope,
      ownScope,
      grants,
      now,
      project,
      currentProject: projectNames(plan.projectIn(isGlobal)),
    });
  const tallies: AmbientTallies[] = [];
  if (plan.hasLocal) {
    tallies.push(await tally(plan.local.reads, plan.originProject, plan.primaryIsGlobal));
  }
  if (plan.hasGlobal && !plan.primaryIsGlobal) {
    tallies.push(await tally(globalSource(ctx).reads, plan.globalOrigin, true));
  }
  const total = tallies.length > 0 ? tallies.reduce(addAmbientTallies) : undefined;
  return total && total.total > 0 ? ambientStateFromTallies(total) : undefined;
}
