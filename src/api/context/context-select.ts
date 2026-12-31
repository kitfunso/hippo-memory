// contextGet's selection stages: the pinned-only branch and the strongest-first branch.
import { calculateStrength, type StrengthModel } from '../../base/memory/strength.js';
import { isRulePin, type MemoryEntry } from '../../base/memory/entry.js';
import { isWorthSurfacing } from '../../base/memory/memory-quality.js';
import { answerKey } from '../../base/util/same-text.js';
import { DEFAULT_LOCAL_BUMP } from '../../base/rank/search-types.js';
import { compareScoredResults } from '../../base/rank/compare.js';
import { scopeMatch } from '../../base/rank/active-scope.js';
import { scopeBoostFor } from '../../domain/search/boosts.js';
import type { HippoConfig } from '../../base/config/config.js';
import {
  promptTokens,
  memoryTokens,
  gatePromptRecall,
  PROMPT_RECALL_MAX_CHARS,
  rankByMeaning,
  scoreOverlap,
  type PromptRecallGate,
} from '../../base/rank/prompt-recall.js';
import { rankBm25 } from '../../domain/search/bm25-search.js';
import type { DeliveryObserver, JudgedCandidate } from '../delivery/delivery-recorder.js';
import type { ContextOptions, ContextResultEntry } from './context-types.js';
import {
  admitWithinBudget,
  cutLongRow,
  newestWorthSurfacing,
  pinsWithinCap,
  promptRecallGateOf,
  promptRecallShareOf,
  strongestWithin,
  type Picked,
} from '../../domain/context/select-policy.js';
import type { ContextPlan } from './context-plan.js';
import type { ContextAdmission, ContextPools } from './context-pools.js';
import { findableText } from '../../base/memory/lead-in.js';

const GLOBAL_DISCOUNT = 1 / DEFAULT_LOCAL_BUMP;

// Share and promote copy a memory to the global store under a new id, so equal content is the only
// link. A pinned copy wins, then the stronger one after the ranking's own global discount; a tie
// keeps the local copy.
export function oneCopyPerMemory(
  local: readonly MemoryEntry[],
  global: readonly MemoryEntry[],
  now: Date,
  strength: StrengthModel,
): [MemoryEntry[], MemoryEntry[]] {
  const score = (e: MemoryEntry, isGlobal: boolean): number =>
    calculateStrength(e, now, strength) * (isGlobal ? GLOBAL_DISCOUNT : 1);
  const best = new Map<string, { entry: MemoryEntry; isGlobal: boolean }>();
  const offer = (entry: MemoryEntry, isGlobal: boolean): void => {
    const held = best.get(answerKey(entry));
    const wins =
      !held ||
      (held.entry.pinned !== entry.pinned
        ? entry.pinned
        : score(entry, isGlobal) > score(held.entry, held.isGlobal));
    if (wins) best.set(answerKey(entry), { entry, isGlobal });
  };
  for (const e of local) offer(e, false);
  for (const e of global) offer(e, true);
  const kept = new Set([...best.values()].map((b) => b.entry));
  return [local.filter((e) => kept.has(e)), global.filter((e) => kept.has(e))];
}

interface PromptCandidate {
  id: string;
  tokens: Set<string>;
  entry: MemoryEntry;
  isGlobal: boolean;
}

export interface SelectPinnedOptions {
  readonly opts: ContextOptions;
  readonly plan: ContextPlan;
  readonly left: number;
  readonly pools: ContextPools;
  readonly admission: ContextAdmission;
  /** Cosine to the prompt by memory id; null = the word gate decides alone. */
  readonly scores: ReadonlyMap<string, number> | null;
  /** A small model's mark for each note it was asked about, by id and in the order asked. */
  readonly marks?: NoteMarks | undefined;
}

export type NoteMarks = ReadonlyMap<string, string>;

/** What ranks the prompt's notes: all of `SelectPinnedOptions` that no budget or mark changes. */
export type PromptRankInput = Omit<SelectPinnedOptions, 'left' | 'marks'>;

/**
 * Pins plus the prompt-recall or recent-N backfill; null means the hook block is turned off, so
 * task state stays out too.
 */
export function selectPinned({
  opts,
  plan,
  left,
  pools,
  admission,
  scores,
  marks,
}: SelectPinnedOptions): ContextResultEntry[] | null {
  const { obs, config: pinnedCfg } = plan;
  if (!pinnedCfg.pinnedInject.enabled) {
    return null;
  }
  // Effective budget: explicit opts.budget wins over config, less what the sections took.
  const effBudget = left;
  const nowP = plan.now;
  const [localPool, globalPool] = loadedOneCopy(plan, pools);
  const picked: Picked<ContextResultEntry> = { items: [], ids: new Set<string>(), used: 0 };

  // The cap reads only the budget and the share, never what recall used, so the pinned block stays
  // byte-stable from prompt to prompt (skipUnchanged).
  const pinnedLocal = localPool.filter((e) => e.pinned);
  const pinnedGlobal = globalPool.filter((e) => e.pinned);
  const rankedPinned = rankPinned(plan, pinnedLocal, pinnedGlobal, nowP);
  const share = plan.promptRecallPending ? promptRecallShareOf(pinnedCfg.pinnedInject) : 0;
  const cap = effBudget - Math.floor(effBudget * share);
  const pins = pinsPersonFirst(rankedPinned, cap, obs);
  const recentBudget = Math.max(0, effBudget - pins.reduce((sum, r) => sum + r.tokens, 0));

  // Prompt recall gates the backfill on the prompt instead of recency.
  if (plan.promptRecallPending) {
    const candidates = (prompt: ReadonlySet<string>): PromptCandidate[] =>
      promptRecallCandidates({ plan, pools, admit: admission.admit, rankedPinned, nowP, prompt });
    const room = { picked, pins, recentBudget };
    backfillFromPrompt(opts, plan, { pinnedCfg, candidates, scores, marks, ...room });
  } else if (plan.includeRecent > 0) {
    backfillRecent(plan, { localPool, globalPool, picked, recentBudget, nowP });
  }

  admitWithinBudget(pins, picked, effBudget, rejectOverBudget(obs));
  return picked.items;
}

/** The loaded rows offered to the observer, then one copy of each memory across both stores. */
function loadedOneCopy(plan: ContextPlan, pools: ContextPools): [MemoryEntry[], MemoryEntry[]] {
  const { obs } = plan;
  const localEntries = pools.local.entries;
  const globalEntries = pools.global.entries;
  obs?.offer(localEntries, plan.primaryIsGlobal);
  obs?.offer(globalEntries, true);
  const [localPool, globalPool] = oneCopyPerMemory(
    localEntries,
    globalEntries,
    plan.now,
    plan.strength,
  );
  obs?.dropMissing(
    [...localEntries, ...globalEntries],
    [...localPool, ...globalPool],
    'load',
    'duplicate',
  );
  return [localPool, globalPool];
}

function rankPinned(
  plan: ContextPlan,
  pinnedLocal: MemoryEntry[],
  pinnedGlobal: MemoryEntry[],
  nowP: Date,
): ContextResultEntry[] {
  const { strength } = plan;
  return [
    ...pinnedLocal.map((e) => ({ entry: e, isGlobal: plan.primaryIsGlobal })),
    ...pinnedGlobal.map((e) => ({ entry: e, isGlobal: true })),
  ]
    .map(({ entry, isGlobal }) => {
      const scopeBoost = scopeBoostFor(scopeMatch(entry.tags, plan.activeScope));
      return {
        entry,
        score:
          calculateStrength(entry, nowP, strength) * (isGlobal ? GLOBAL_DISCOUNT : 1) * scopeBoost,
        tokens: plan.price(entry, isGlobal),
        isGlobal,
      };
    })
    .sort(compareScoredResults);
}

interface BackfillFromPromptOptions {
  readonly pinnedCfg: HippoConfig;
  readonly candidates: (prompt: ReadonlySet<string>) => PromptCandidate[];
  readonly scores: ReadonlyMap<string, number> | null;
  readonly marks: NoteMarks | undefined;
  readonly picked: Picked<ContextResultEntry>;
  readonly pins: readonly ContextResultEntry[];
  readonly recentBudget: number;
}

/** The pins that fit `cap`: a pin a person set outranks one a compaction summary made, whatever
 * their strengths. */
function pinsPersonFirst(
  ranked: readonly ContextResultEntry[],
  cap: number,
  obs: DeliveryObserver | undefined,
): ContextResultEntry[] {
  const own = pinsWithinCap(
    ranked.filter((r) => !isRulePin(r.entry)),
    cap,
    rejectOverBudget(obs),
  );
  const used = own.reduce((sum, r) => sum + r.tokens, 0);
  const rules = ranked.filter((r) => isRulePin(r.entry));
  return [...own, ...pinsWithinCap(rules, cap - used, rejectOverBudget(obs))];
}

function rejectOverBudget(
  obs: DeliveryObserver | undefined,
): ((row: ContextResultEntry) => void) | undefined {
  return (
    obs &&
    ((r) =>
      obs.reject(r.entry, { stage: 'budget', reason: 'budget', score: r.score, tokens: r.tokens }))
  );
}

function backfillFromPrompt(
  opts: ContextOptions,
  plan: ContextPlan,
  options: BackfillFromPromptOptions,
): void {
  const { pinnedCfg, candidates, scores, marks = new Map<string, string>() } = options;
  const gate = promptRecallGateOf(pinnedCfg.pinnedInject);
  const prompt = opts.prompt ?? '';
  const p = promptTokens(prompt);
  if (p.size === 0) return;
  const read: PromptRead = { prompt, p, items: candidates(p), gate };
  const ranked = rankForPrompt(plan, read, scores);
  const kept = markedRows(ranked, read, marks).slice(0, gate.maxItems);
  plan.obs?.gated(judgedRows(ranked, read, marks), new Set(kept.map((g) => g.item.id)));
  const rows = kept.map((g) => ({
    entry: g.item.entry,
    score: g.score,
    tokens: plan.price(g.item.entry, g.item.isGlobal, true),
    isGlobal: g.item.isGlobal,
    promptRecall: true,
  }));
  admitRecalled(plan, rows, options);
}

/** One prompt and what its notes are ranked from. */
interface PromptRead {
  readonly prompt: string;
  readonly p: ReadonlySet<string>;
  readonly items: PromptCandidate[];
  readonly gate: PromptRecallGate;
}

interface ScoredItem {
  readonly item: PromptCandidate;
  readonly score: number;
}

/** Today's ranking, before the maxItems cut and any mark. */
function rankForPrompt(plan: ContextPlan, read: PromptRead, scores: PromptRankInput['scores']) {
  const { prompt, p, items, gate } = read;
  // The gate admits, the recall ranker orders, and maxItems cuts last, so a long row that holds most
  // of the prompt is not cut by short rows that share fewer of its words.
  const cleared = gatePromptRecall(p, items, { ...gate, maxItems: Number.POSITIVE_INFINITY });
  const ordered = orderLikeRecall(prompt, cleared, plan);
  const meant = scores && rankByMeaning(ordered, items, scores);
  const todays: readonly ScoredItem[] = meant
    ? meant.flatMap(({ item, score, cleared: ok }) =>
        ok && score !== null ? [{ item, score }] : [],
      )
    : ordered;
  return { meant, todays };
}

type Ranked = ReturnType<typeof rankForPrompt>;

const wordScore = ({ p, gate }: PromptRead, item: PromptCandidate): number =>
  scoreOverlap(p, item.tokens, gate.metric).score;

/** Today's rows less each NO, plus each FITS; only a FITS may stand past today's cut. */
function markedRows(
  { meant, todays }: Ranked,
  read: PromptRead,
  marks: NoteMarks,
): readonly ScoredItem[] {
  const top = new Set(todays.slice(0, read.gate.maxItems).map((g) => g.item.id));
  const held = new Set(todays.map((g) => g.item.id));
  const byId = new Map(read.items.map((item) => [item.id, item]));
  // With scores every note has its place. Without, one the gate cut follows in the order asked.
  const all: readonly ScoredItem[] = meant
    ? meant.map(({ item, score }) => ({ item, score: score ?? wordScore(read, item) }))
    : [
        ...todays,
        ...[...marks.keys()].flatMap((id) => {
          const item = held.has(id) ? undefined : byId.get(id);
          return item ? [{ item, score: wordScore(read, item) }] : [];
        }),
      ];
  return all.filter(({ item }) => {
    const mark = marks.get(item.id);
    return mark === 'FITS' || (mark !== 'NO' && top.has(item.id));
  });
}

/** Each candidate as the delivery log has it: a NO was not let through, and a FITS was. */
function judgedRows({ meant }: Ranked, read: PromptRead, marks: NoteMarks): JudgedCandidate[] {
  const judged: JudgedCandidate[] =
    meant?.map(({ item, score, cleared }) => ({ id: item.id, score, cleared })) ??
    judgedByWords(read.p, read.items, read.gate);
  const byId = new Map(read.items.map((item) => [item.id, item]));
  return judged.map((row) => {
    const mark = marks.get(row.id);
    if (mark === 'NO') return { ...row, cleared: false };
    const item = mark === 'FITS' ? byId.get(row.id) : undefined;
    return item ? { ...row, cleared: true, score: row.score ?? wordScore(read, item) } : row;
  });
}

/** The notes a small model is asked about, best first: today's, then each other candidate, by
 * meaning when there are scores, else by the word ranker. Reads only, and reports nothing. */
export function promptNotesByRank(input: PromptRankInput): MemoryEntry[] {
  const { opts, plan, pools, admission, scores } = input;
  const prompt = opts.prompt ?? '';
  const p = promptTokens(prompt);
  const { pinnedInject } = plan.config;
  if (!pinnedInject.enabled || !plan.promptRecallPending || p.size === 0) return [];
  // No observer: the selection that follows reports each candidate once.
  const quiet: ContextPlan = { ...plan, obs: undefined };
  const [localPool, globalPool] = loadedOneCopy(quiet, pools);
  const rankedPinned = rankPinned(
    quiet,
    localPool.filter((e) => e.pinned),
    globalPool.filter((e) => e.pinned),
    plan.now,
  );
  const items = promptRecallCandidates({
    plan: quiet,
    pools,
    admit: admission.admit,
    rankedPinned,
    nowP: plan.now,
    prompt: p,
  });
  const read: PromptRead = { prompt, p, items, gate: promptRecallGateOf(pinnedInject) };
  const { meant, todays } = rankForPrompt(quiet, read, scores);
  const every = { ...read.gate, threshold: 0, minShared: 0, maxItems: Number.POSITIVE_INFINITY };
  const rest = meant ?? orderLikeRecall(prompt, gatePromptRecall(p, items, every), quiet);
  const first = [...todays.slice(0, read.gate.maxItems), ...rest];
  return [...new Set(first.map(({ item }) => item.entry))];
}

/** Admits the recalled rows that fit, then one longer row cut into the room left, at its rank. */
function admitRecalled(
  plan: ContextPlan,
  rows: readonly ContextResultEntry[],
  { picked, pins, recentBudget }: BackfillFromPromptOptions,
): void {
  const over: ContextResultEntry[] = [];
  admitWithinBudget(rows, picked, recentBudget, (r) => over.push(r));
  const sent = [...picked.items, ...pins];
  // With the entry limit full, a cut row would push another row past it.
  const cut =
    sent.length < plan.limit
      ? cutLongRow(rows, sent, recentBudget - picked.used, (r) =>
          plan.price(r.entry, r.isGlobal === true, true),
        )
      : undefined;
  if (cut) {
    const rank = rows.findIndex((r) => r.entry.id === cut.entry.id);
    const at = rows.slice(0, rank).filter((r) => picked.ids.has(r.entry.id)).length;
    picked.items.splice(at, 0, cut);
    picked.ids.add(cut.entry.id);
    picked.used += cut.tokens;
  }
  // Logged only now: the first reject reason sticks, and the cut row is not rejected.
  const reject = rejectOverBudget(plan.obs);
  if (reject) over.filter((r) => r.entry.id !== cut?.entry.id).forEach(reject);
}

type GatedCandidates = ReturnType<typeof gatePromptRecall<PromptCandidate>>;

/** Each candidate as the word gate judged it, for the delivery log. */
function judgedByWords(
  p: ReadonlySet<string>,
  candidates: readonly PromptCandidate[],
  gate: PromptRecallGate,
): JudgedCandidate[] {
  return candidates.map(({ id, tokens }) => {
    const { score, shared } = scoreOverlap(p, tokens, gate.metric);
    return { id, score, cleared: score >= gate.threshold && shared >= gate.minShared };
  });
}

// No cwd: the api reads no working folder, and on the served hook route the machine's is the daemon's.
function orderLikeRecall(
  prompt: string,
  cleared: GatedCandidates,
  plan: ContextPlan,
): GatedCandidates {
  const waiting = new Map(cleared.map((g) => [g.item.entry.id, g]));
  const ranked = rankBm25(
    prompt.slice(0, PROMPT_RECALL_MAX_CHARS),
    cleared.map((g) => g.item.entry),
    {
      scope: plan.activeScope,
      runtime: plan.config.runtime,
      switches: plan.switches,
      now: plan.now,
      budget: Number.POSITIVE_INFINITY,
    },
  );
  const ordered: GatedCandidates = [];
  for (const { entry } of ranked) {
    // The ranker's pool is the cleared rows, so a miss is an id it returned twice.
    const g = waiting.get(entry.id);
    if (g === undefined) continue;
    ordered.push(g);
    waiting.delete(entry.id);
  }
  // A cleared row the ranker scored 0 or dropped as a copy still follows, in gate order.
  return [...ordered, ...cleared.filter((g) => waiting.has(g.item.entry.id))];
}

interface PromptRecallCandidatesOptions {
  readonly plan: ContextPlan;
  readonly pools: ContextPools;
  readonly admit: (e: MemoryEntry) => boolean;
  readonly rankedPinned: ContextResultEntry[];
  readonly nowP: Date;
  readonly prompt: ReadonlySet<string>;
}

// Candidates came off the ambient load's own connection (the recall request), not a fresh open.
function promptRecallCandidates({
  plan,
  pools,
  admit,
  rankedPinned,
  nowP,
  prompt,
}: PromptRecallCandidatesOptions): PromptCandidate[] {
  const { obs, primaryIsGlobal } = plan;
  // A candidate carrying a pin's text would inject that memory a second time.
  const pinnedText = new Set(rankedPinned.map((r) => answerKey(r.entry)));
  const ineligibleReason = (e: MemoryEntry): 'scope' | 'pinned' | 'quality' | 'duplicate' | null =>
    !admit(e)
      ? 'scope'
      : e.pinned
        ? 'pinned'
        : !isWorthSurfacing(e)
          ? 'quality'
          : pinnedText.has(answerKey(e))
            ? 'duplicate'
            : null;
  const eligible = (e: MemoryEntry): boolean => {
    const why = ineligibleReason(e);
    if (why !== null && why !== 'pinned') obs?.reject(e, { stage: 'eligible', reason: why });
    return why === null;
  };
  obs?.offer(pools.local.recall ?? [], primaryIsGlobal, 'prompt-recall');
  obs?.offer(pools.global.recall ?? [], true, 'prompt-recall');
  const localEligible = (pools.local.recall ?? []).filter(eligible);
  const globalEligible = (pools.global.recall ?? []).filter(eligible);
  const { strength } = plan;
  const [localCandidates, globalCandidates] = oneCopyPerMemory(
    localEligible,
    globalEligible,
    nowP,
    strength,
  );
  obs?.dropMissing(
    [...localEligible, ...globalEligible],
    [...localCandidates, ...globalCandidates],
    'eligible',
    'duplicate',
  );
  return promptCandidateItems(localCandidates, globalCandidates, primaryIsGlobal, prompt);
}

function promptCandidateItems(
  localCandidates: MemoryEntry[],
  globalCandidates: MemoryEntry[],
  primaryIsGlobal: boolean,
  prompt: ReadonlySet<string>,
): PromptCandidate[] {
  const seenCandidateIds = new Set<string>();
  const candidateItems: PromptCandidate[] = [];
  // Local wins the id collision (a global row synced into the local store).
  for (const [entries, isGlobal] of [
    [localCandidates, primaryIsGlobal],
    [globalCandidates, true],
  ] as const) {
    for (const e of entries) {
      if (seenCandidateIds.has(e.id)) continue;
      seenCandidateIds.add(e.id);
      candidateItems.push({
        id: e.id,
        tokens: memoryTokens(findableText(e), prompt),
        entry: e,
        isGlobal,
      });
    }
  }
  return candidateItems;
}

interface BackfillRecentOptions {
  readonly localPool: MemoryEntry[];
  readonly globalPool: MemoryEntry[];
  readonly picked: Picked<ContextResultEntry>;
  readonly recentBudget: number;
  readonly nowP: Date;
}

function backfillRecent(plan: ContextPlan, options: BackfillRecentOptions): void {
  const { localPool, globalPool, picked, recentBudget, nowP } = options;
  const { strength } = plan;
  const candidates = [
    ...localPool.map((entry) => ({ entry, isGlobal: plan.primaryIsGlobal })),
    ...globalPool.map((entry) => ({ entry, isGlobal: true })),
  ];
  const recent = newestWorthSurfacing(candidates, plan.includeRecent).map(
    ({ entry, isGlobal }) => ({
      entry,
      score: calculateStrength(entry, nowP, strength) * (isGlobal ? GLOBAL_DISCOUNT : 1),
      tokens: plan.price(entry, isGlobal),
      isGlobal,
    }),
  );
  admitWithinBudget(recent, picked, recentBudget, rejectOverBudget(plan.obs));
}

/** No query: the strongest memories by strength, up to budget. */
export function selectStrongest(
  plan: ContextPlan,
  left: number,
  pools: ContextPools,
): ContextResultEntry[] {
  const { now, strength } = plan;
  const [localPool, globalPool] = oneCopyPerMemory(
    pools.local.entries,
    pools.global.entries,
    now,
    strength,
  );
  const localRanked = localPool.map((e) => ({
    entry: e,
    score: calculateStrength(e, now, strength),
    tokens: plan.price(e, plan.primaryIsGlobal),
    isGlobal: plan.primaryIsGlobal,
  }));

  const globalRanked = globalPool.map((e) => ({
    entry: e,
    score: calculateStrength(e, now, strength) * GLOBAL_DISCOUNT,
    tokens: plan.price(e, true),
    isGlobal: true,
  }));

  return strongestWithin(localRanked, globalRanked, left);
}
