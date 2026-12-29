// Session context assembly under a token budget.

import { estimateTokens } from '../base/util/token-text.js';
import { leadInField, shownText } from '../base/memory/lead-in.js';
import { untrustedField, type UntrustedKind } from '../domain/trust/instruction-detect.js';
import type { MemoryEntry } from '../base/memory/entry.js';
import { assertScopeRequestAllowed, personalScopeOf } from '../base/scope/recall-scope.js';
import { projectNames, readsOwnStore } from '../base/scope/project-identity.js';
import { eligibleSummaryParents } from './summary-parents.js';
import type { CallerProject } from './prompt-hook.js';
import { sharedStoreOf, type Context, type ContextWith } from './types.js';
import { noteProjectHome, notePrivateRead } from './private-reads.js';
import type { SessionRawCount, SessionRawKey } from '../base/ports/store/context-reads.js';
import { DEFAULT_ASSEMBLE_BUDGET, DEFAULT_FRESH_TAIL_COUNT } from '../base/util/limits.js';

export { DEFAULT_FRESH_TAIL_COUNT };
const DEFAULT_ROW_CAP = 5000;

export { DEFAULT_ASSEMBLE_BUDGET };

export interface AssembleOptions {
  /** Token budget. Default DEFAULT_ASSEMBLE_BUDGET. */
  budget?: number;
  /** Recent raw rows always kept verbatim. Default 10. */
  freshTailCount?: number;
  /** Substitute parent summaries for older raws when ≥2 share a level-2 ancestor. Default true. */
  summarizeOlder?: boolean;
  /** Exact scope match when set, so an authorised caller can assemble a private session.
   * Unset: default-deny hides `unknown:legacy` and private rows, bar the caller's own and the project team's. */
  scope?: string;
  /** Hard cap on the session raws the window is chosen from (default 5000); `truncated` is set
   * when it is hit. */
  rowCap?: number;
  cost?: AssembleCost;
  project?: CallerProject;
}

// Absent, the budget pays for content alone. `fixed` gets the largest count the header can print.
// `item` must not shrink as `content` grows: the window is chosen before the content is read.
export interface AssembleCost {
  item: (it: AssembledContextItem) => number;
  fixed: (widest: number) => number;
}

export interface AssembledContextItem {
  id: string;
  content: string;
  /** The conversation text that led into the memory; absent when unset. */
  leadIn?: string;
  /** ISO timestamp of the source row's `created` field (or `earliest_at` for substituted
   * summaries). */
  createdAt: string;
  /** Fresh-tail protected window (last freshTailCount raws). */
  isFreshTail?: boolean;
  /** Level-2 summary substituted for older raw rows that share a parent. */
  isSummary?: boolean;
  /** When isSummary, the raw ids this summary covers. drillDown recovers the originals. */
  substitutedFor?: string[];
  /** Decay × retrieval × emotional. Lets callers render a confidence hint without re-deriving
   * from MemoryEntry. */
  strength: number;
  /** Set on an untrusted row, so a text reader frames it. */
  untrusted?: UntrustedKind;
}

export interface AssembleResult {
  sessionId: string;
  items: AssembledContextItem[];
  tokens: number;
  /** Tenant + scope-filtered raw row count, uncapped by `rowCap`, so "session has N msgs" stays
   * accurate for a windowed items[]. */
  totalRaw: number;
  summarized: number;
  evicted: number;
  /** True when `rowCap` truncated the window; the cap keeps the NEWEST rows, so older rows
   * beyond it are absent. */
  truncated: boolean;
}

/** Chronological context window for a session; over budget, evicts the lowest-strength non-fresh-tail item first (fresh
 *  tail is never evicted).
 *  Returns `items: []` for an empty sessionId, no raws, or when every row fails the scope/tenant filter. */
export async function assemble(
  ctx: ContextWith<'dagReads'>,
  sessionId: string,
  opts: AssembleOptions = {},
): Promise<AssembleResult> {
  assertScopeRequestAllowed(ctx.actor, opts.scope);
  const budget = opts.budget ?? DEFAULT_ASSEMBLE_BUDGET;
  const freshTailCount = opts.freshTailCount ?? DEFAULT_FRESH_TAIL_COUNT;
  const summarizeOlder = opts.summarizeOlder ?? true;
  const own = personalScopeOf(ctx.actor) ?? undefined;

  if (!sessionId) return emptyResult(sessionId, 0, false);

  const { scoped, totalRaw, truncated, query } = await loadScopedKeys(ctx, sessionId, opts, own);
  if (scoped.length === 0) return emptyResult(sessionId, totalRaw, truncated);

  // Split newest N into fresh tail; rest is older.
  const tailStartIdx = Math.max(0, scoped.length - freshTailCount);
  const olderRows = scoped.slice(0, tailStartIdx);
  const tailRows = scoped.slice(tailStartIdx);

  // Substitute parent summaries for older rows that share one.
  const { olderItems, summarized } =
    summarizeOlder && olderRows.length > 0
      ? await substituteSummaries(ctx, { olderRows, query, project: opts.project })
      : { olderItems: olderRows.map(keyItem), summarized: 0 };

  const tailItems = tailRows.map((k) => ({ ...keyItem(k), isFreshTail: true }));

  // Byte compare is chronological for the fixed-form UTC ISO timestamps (invariant documented in
  // src/base/memory/entry.ts above MemoryEntry).
  const cmpIso = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  olderItems.sort((a, b) => cmpIso(a.createdAt, b.createdAt));
  tailItems.sort((a, b) => cmpIso(a.createdAt, b.createdAt));
  const itemCost = opts.cost?.item ?? ((it: AssembledContextItem) => estimateTokens(shownText(it)));
  const room = budget - (opts.cost?.fixed(Math.max(budget, totalRaw)) ?? 0);
  const { items, tokens, evicted } = await fitToBudget(
    ctx,
    query,
    [...olderItems, ...tailItems],
    itemCost,
    room,
  );
  if (items.length > 0) await noteAssembled(ctx, opts.scope ?? null, items);

  return { sessionId, items, tokens, totalRaw, summarized, evicted, truncated };
}

// Past the asked scope, the keys add only the caller's own and the home noted above.
async function noteAssembled(
  ctx: Context,
  scope: string | null,
  items: readonly AssembledContextItem[],
): Promise<void> {
  const own = sharedStoreOf(ctx) ? personalScopeOf(ctx.actor) : null;
  // An item names no scope, and a save compares its text with the person's own notes by their ids.
  const rows =
    own === null
      ? []
      : await ctx.store.entriesByIds(
          items.map((item) => item.id),
          ctx.tenantId,
        );
  await notePrivateRead(ctx, [
    ...(scope === own ? [] : [{ scope }]),
    ...rows.filter((row) => row.scope === own),
  ]);
}

// Priced at a content length that cannot exceed the real one, so the first pass drops only rows the
// real costs drop too; the rows left are then read whole and the same eviction runs on them.
async function fitToBudget(
  ctx: ContextWith<'dagReads'>,
  query: SessionRawCount,
  start: AssembledContextItem[],
  itemCost: (it: AssembledContextItem) => number,
  room: number,
): Promise<BudgetFit> {
  const first = evictToBudget(start, itemCost, room);
  const second = evictToBudget(await withContent(ctx, query, first.items), itemCost, room);
  return { ...second, evicted: first.evicted + second.evicted };
}

/** A key as an item whose content is as long as the row's, and nothing else. */
function keyItem(k: SessionRawKey): AssembledContextItem {
  return {
    id: k.id,
    content: 'x'.repeat(k.contentLength),
    createdAt: k.created,
    strength: k.strength,
  };
}

// Read under the rule the keys were chosen by, so a row a write hid or deleted since is left out.
async function withContent(
  ctx: ContextWith<'dagReads'>,
  query: SessionRawCount,
  items: AssembledContextItem[],
): Promise<AssembledContextItem[]> {
  const ids = items.filter((it) => !it.isSummary).map((it) => it.id);
  const read = ids.length > 0 ? await ctx.store.dagReads.sessionRawRows({ ...query, ids }) : [];
  const rows = new Map(read.map((r) => [r.id, r]));
  return items.flatMap((it) => {
    if (it.isSummary) return [it];
    const row = rows.get(it.id);
    if (!row) return [];
    return [it.isFreshTail ? freshTailItem(row) : rawItem(row)];
  });
}

function emptyResult(sessionId: string, totalRaw: number, truncated: boolean): AssembleResult {
  return { sessionId, items: [], tokens: 0, totalRaw, summarized: 0, evicted: 0, truncated };
}

/** The keys of the session's raw rows the caller may see, newest `rowCap` at most, with the
 * uncapped count of them. */
interface ScopedKeys {
  scoped: SessionRawKey[];
  totalRaw: number;
  truncated: boolean;
  /** The admission the keys were read under. */
  query: SessionRawCount;
}

async function loadScopedKeys(
  ctx: ContextWith<'dagReads'>,
  sessionId: string,
  opts: AssembleOptions,
  own: string | undefined,
): Promise<ScopedKeys> {
  // Never the actor's own grants: one such read would tie the session to another scope.
  const home = opts.scope ? null : await noteProjectHome(ctx, opts.project);
  const rowCap = opts.rowCap ?? DEFAULT_ROW_CAP;
  const dag = ctx.store.dagReads;
  const query: SessionRawCount = {
    tenantId: ctx.tenantId,
    sessionId,
    scope: opts.scope,
    ownScope: own,
    grants: home === null ? undefined : [home],
    // A project's own store can hold names its folder had before.
    origins: opts.project && !readsOwnStore(opts.project) ? projectNames(opts.project) : undefined,
  };
  const keys = await dag.sessionRawKeys({ ...query, limit: rowCap > 0 ? rowCap + 1 : rowCap });
  const truncated = rowCap > 0 && keys.length > rowCap;
  const scoped = truncated ? keys.slice(1) : keys;
  // The scope rule runs in SQL, so a no-scope caller cannot infer private rows by comparing
  // totalRaw to items.length.
  const totalRaw = truncated ? await dag.sessionRawCount(query) : scoped.length;
  return { scoped, totalRaw, truncated, query };
}

function rawItem(r: MemoryEntry): AssembledContextItem {
  return {
    id: r.id,
    content: r.content,
    ...leadInField(r),
    ...untrustedField(r.tags),
    createdAt: r.created,
    strength: r.strength,
  };
}

function freshTailItem(r: MemoryEntry): AssembledContextItem {
  return {
    id: r.id,
    content: r.content,
    ...leadInField(r),
    ...untrustedField(r.tags),
    createdAt: r.created,
    isFreshTail: true,
    strength: r.strength,
  };
}

/** Older rows with every level-2 parent shared by two or more of them standing in for those
 * rows. */
interface SubstitutedOlder {
  olderItems: AssembledContextItem[];
  summarized: number;
}

interface SubstituteSummariesOptions {
  readonly olderRows: SessionRawKey[];
  /** The admission the keys were read under. */
  readonly query: SessionRawCount;
  readonly project: CallerProject | undefined;
}

async function substituteSummaries(
  ctx: Context,
  { olderRows, query, project }: SubstituteSummariesOptions,
): Promise<SubstitutedOlder> {
  const olderItems: AssembledContextItem[] = [];
  let summarized = 0;
  const olderByParent = groupByParent(olderRows);
  const eligibleParentIds = Array.from(olderByParent.keys()).filter(
    (pid) => (olderByParent.get(pid)?.length ?? 0) >= 2,
  );
  const parents =
    eligibleParentIds.length > 0
      ? eligibleSummaryParents(
          await ctx.store.entriesByIds(eligibleParentIds, ctx.tenantId),
          query.scope,
          query.ownScope,
          project,
          query.grants,
        )
      : [];
  const claimedRawIds = new Set<string>();
  for (const parent of parents) {
    const claimed = (olderByParent.get(parent.id) ?? []).map((r) => r.id);
    claimed.forEach((id) => claimedRawIds.add(id));
    olderItems.push(summaryItem(parent, claimed));
    summarized += claimed.length;
  }
  for (const r of olderRows) {
    if (claimedRawIds.has(r.id)) continue;
    olderItems.push(keyItem(r));
  }
  return { olderItems, summarized };
}

function groupByParent(rows: SessionRawKey[]): Map<string, SessionRawKey[]> {
  const byParent = new Map<string, SessionRawKey[]>();
  for (const r of rows) {
    if (!r.dagParentId) continue;
    const list = byParent.get(r.dagParentId) ?? [];
    list.push(r);
    byParent.set(r.dagParentId, list);
  }
  return byParent;
}

function summaryItem(parent: MemoryEntry, claimed: string[]): AssembledContextItem {
  return {
    id: parent.id,
    content: parent.content,
    ...untrustedField(parent.tags),
    createdAt: parent.earliestAt ?? parent.created,
    isSummary: true,
    substitutedFor: claimed,
    strength: parent.strength,
  };
}

/** Drops the weakest non-fresh-tail item until the total fits `room`; fresh-tail items are never
 * evicted. */
interface BudgetFit {
  items: AssembledContextItem[];
  tokens: number;
  evicted: number;
}

function evictToBudget(
  start: AssembledContextItem[],
  itemCost: (it: AssembledContextItem) => number,
  room: number,
): BudgetFit {
  let items = start;
  let tokens = items.reduce((acc, it) => acc + itemCost(it), 0);
  let evicted = 0;
  while (tokens > room && items.length > 0) {
    let worstIdx = -1;
    let worstStrength = Infinity;
    for (let i = 0; i < items.length; i++) {
      if (items[i].isFreshTail) continue;
      if (items[i].strength < worstStrength) {
        worstStrength = items[i].strength;
        worstIdx = i;
      }
    }
    if (worstIdx === -1) break;
    const cost = itemCost(items[worstIdx]);
    items = items.filter((_, i) => i !== worstIdx);
    tokens -= cost;
    evicted++;
  }
  return { items, tokens, evicted };
}
