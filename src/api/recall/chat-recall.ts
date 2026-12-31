// What a chat app may read from this PC: the notes chat apps saved and the open notes of picked projects.

import { CHAT_SOURCE_PREFIX, EXTRACTED_TAG, type MemoryEntry } from '../../base/memory/entry.js';
import { isRetired } from '../../base/memory/merged-row.js';
import type { EntryNarrowing } from '../../base/ports/store/reports.js';
import type { EntryPage } from '../../base/ports/store/types.js';
import type { SearchResult } from '../../base/rank/search-types.js';
import type { ProjectIdentity } from '../../base/scope/project-identity.js';
import { recallProjectAdmits } from '../../base/scope/read-admission.js';
import { UNTRUSTED_TAGS } from '../../base/scope/recall-scope.js';
import { compareScoredResults } from '../../base/rank/compare.js';
import type { ChatAppSlug } from '../../host/chat-connections.js';
import { READ_PAGE_ROWS } from '../../base/util/pages.js';
import { errorFields, log } from '../../base/util/log.js';
import { detectSecret } from '../../base/util/secret-detect.js';
import { UNTRUSTED_ORIGIN_TAG } from '../../base/util/trust-tags.js';
import { fitBudget } from '../../domain/search/finalize.js';
import { rankStores, vectorSourceOf } from '../../domain/search/hybrid.js';
import { startQueryEmbedDeadline } from '../../domain/search/vector.js';
import { recordTokens } from '../tokens.js';
import { readOnlyOf, type ContextWith } from '../types.js';
import {
  callerOf,
  recallAuditMetadata,
  recallAuditRow,
  RECALL_RECORDING,
  strengthenOf,
} from './finish.js';

type ReadContext = ContextWith<never, 'vectors' | 'graphReads'>;
/** What a project's own store is read through: what `cliStore` or a stdio host hands over. */
type ProjectAt = Pick<ReadContext, 'store' | 'config'>;

/** A project the person picked: the name the app sees, the identity its rows are judged by, its own store. */
export interface ChatProject {
  readonly name: string;
  readonly identity: ProjectIdentity;
  readonly open: () => ProjectAt | Promise<ProjectAt>;
}

/** The chat app on the other end of an MCP call, and what the person picked for it. */
export interface ChatApp {
  readonly slug: ChatAppSlug;
  readonly projects: readonly ChatProject[];
}

/** The most notes one place gives, newest first; a hidden row uses none of it. */
export const CHAT_PLACE_CAP = 5000;
const CHAT_BUDGET_TOKENS = 1500;
/** A chain of merged rows longer than this is a ring. */
const PARENT_DEPTH = 32;
/** A failed call can hold a key, and a capture can hold the person's own typed words. */
const HIDDEN_SOURCES: readonly string[] = ['tool-failure', 'capture'];
const HIDDEN_TAG = /^(source:|(user-message|session-digest|compaction-memory|auto-captured)$)/;

type Rule = (row: MemoryEntry) => boolean;
type Rows = readonly MemoryEntry[];

/** Both places: nothing scoped, replaced or invalidated, and nothing that reads as a secret. */
const unhidden: Rule = (row) => row.scope === null && !isRetired(row) && !detectSecret(row).flagged;

const chatNote: Rule = (row) =>
  row.source.startsWith(CHAT_SOURCE_PREFIX) &&
  row.tags.includes(UNTRUSTED_ORIGIN_TAG) &&
  row.originProject === '' &&
  unhidden(row);

const projectNote =
  (identity: ProjectIdentity): Rule =>
  (row) =>
    // A note of no project is a home note that `hippo sync` copied down.
    row.originProject !== '' &&
    !row.tags.some((tag) => HIDDEN_TAG.test(tag)) &&
    !HIDDEN_SOURCES.includes(row.source) &&
    (row.dagLevel ?? 0) < 2 &&
    recallProjectAdmits(row, { ...identity, inOwnStore: true }) &&
    unhidden(row);

/** Every page of the tenant's rows that `filter` matches, newest first. */
async function* pages(ctx: ReadContext, filter: EntryNarrowing) {
  let after: EntryPage['next'] = null;
  do {
    ctx.signal?.throwIfAborted();
    const request = { limit: READ_PAGE_ROWS, after: after ?? undefined, newest: true };
    const where = { ...filter, tenantId: ctx.tenantId };
    const page: EntryPage = await ctx.store.entriesWhere(where, request);
    yield page.entries;
    after = page.next;
  } while (after);
}

const madeFrom = (row: MemoryEntry) => [
  ...row.parents,
  ...(row.extractedFrom ? [row.extractedFrom] : []),
];

/** The person retires what recall shows them, a merged row or a fact, so the notes under it retire too. */
// SHORTCUT: reads every merged row and fact of the tenant on each call; a store read by parent id ends that.
async function retiredThroughCopies(ctx: ReadContext): Promise<ReadonlySet<string>> {
  const copies = new Map<string, MemoryEntry>();
  for (const filter of [{ source: 'consolidation' }, { tag: EXTRACTED_TAG }]) {
    for await (const rows of pages(ctx, filter)) for (const row of rows) copies.set(row.id, row);
  }
  const retired = new Set([...copies.values()].filter(isRetired).flatMap(madeFrom));
  // A Set also walks what is added while it runs, so a merge of merges is followed down.
  for (const id of retired) {
    const copy = copies.get(id);
    if (copy) for (const under of madeFrom(copy)) retired.add(under);
  }
  return retired;
}

/** The rows `shows` passes that were made from nothing it hides: a fact's source, a merged row's parents. */
async function standing(ctx: ReadContext, rows: Rows, shows: Rule, depth = 0): Promise<Rows> {
  const passed = depth > PARENT_DEPTH ? [] : rows.filter(shows);
  const ids = passed.flatMap(madeFrom);
  if (!ids.length) return passed;
  const under = await ctx.store.entriesByIds(ids, ctx.tenantId);
  const held = new Map(under.map((row) => [row.id, row]));
  const good = new Set((await standing(ctx, under, shows, depth + 1)).map((row) => row.id));
  // A review writes the approved text with the held row as its parent, which that row replaced.
  const hides = (id: string, row: MemoryEntry) =>
    !good.has(id) && held.has(id) && held.get(id)?.supersededBy !== row.id;
  return passed.filter(
    (row) =>
      (!row.extractedFrom || good.has(row.extractedFrom)) &&
      !row.parents.some((id) => hides(id, row)),
  );
}

/** The newest rows of one place, without a typed lead-in, or a source link that nothing scans for secrets. */
async function readPlace(ctx: ReadContext, filter: EntryNarrowing, rule: Rule) {
  const retired = await retiredThroughCopies(ctx);
  const shows: Rule = (row) => !retired.has(row.id) && rule(row);
  const kept: MemoryEntry[] = [];
  for await (const rows of pages(ctx, filter)) {
    kept.push(...(await standing(ctx, rows, shows)));
    if (kept.length >= CHAT_PLACE_CAP) break;
  }
  return kept.slice(0, CHAT_PLACE_CAP).map((row) => ({
    ...row,
    tags: row.tags.filter((tag) => UNTRUSTED_TAGS.includes(tag)),
    leadIn: null,
    artifactRef: null,
  }));
}

/** The chat apps' notes (name '') or a project; no `rows` means it is not reachable. */
export interface ChatPlace {
  readonly name: string;
  readonly ctx: ReadContext;
  readonly rows?: readonly MemoryEntry[];
}

export type ChatResult = SearchResult & { readonly place: ChatPlace };

export async function homePlace(ctx: ReadContext): Promise<ChatPlace> {
  const filter = { sourcePrefix: CHAT_SOURCE_PREFIX, origins: [''], live: true } as const;
  return { name: '', ctx, rows: await readPlace(ctx, filter, chatNote) };
}

async function projectPlace(home: ReadContext, project: ChatProject): Promise<ChatPlace> {
  const { name } = project;
  try {
    const { store, config } = await project.open();
    const ctx = { ...home, store, config, reach: undefined, callers: undefined };
    return { name, ctx, rows: await readPlace(ctx, { live: true }, projectNote(project.identity)) };
  } catch (err) {
    home.signal?.throwIfAborted();
    log.warn(`chat app: project ${name} is not reachable`, errorFields(err));
    return { name, ctx: home };
  }
}

/** The chat apps' own notes, then every project picked for this app. */
export const readChatPlaces = async (ctx: ReadContext, app: ChatApp): Promise<ChatPlace[]> =>
  Promise.all([homePlace(ctx), ...app.projects.map((project) => projectPlace(ctx, project))]);

/** What a session starts from: pinned notes first, then the newest. */
function startList(places: readonly ChatPlace[]): ChatResult[] {
  const unscored = { score: 0, bm25: 0, cosine: 0, tokens: 0 };
  return places
    .flatMap((place) => (place.rows ?? []).map((entry) => ({ ...unscored, entry, place })))
    .sort(
      ({ entry: a }, { entry: b }) => +b.pinned - +a.pinned || b.created.localeCompare(a.created),
    );
}

/** Every place's rows scored on one scale; a row that shares no word or meaning with `query` drops out. */
async function ranked(ctx: ReadContext, places: readonly ChatPlace[], query: string) {
  const { signal, infra } = ctx;
  const { runtime } = ctx.config;
  const stores = places.map((place) => ({
    entries: [...(place.rows ?? [])],
    source: vectorSourceOf({ ...place.ctx, embedderFor: infra.embedderFor }),
  }));
  const queryEmbedDeadline = startQueryEmbedDeadline({ runtime, signal });
  const options = { now: infra.clock(), budget: Infinity, mmr: false, runtime, signal };
  const rankings = await rankStores(query, stores, { ...options, queryEmbedDeadline });
  return places
    .flatMap((place, i) => rankings[i].results.map((result) => ({ ...result, place })))
    .sort(compareScoredResults);
}

/** The notes shown within a budget, ranked for `query` or else the start list, recorded in each store. */
export async function showChatNotes(
  ctx: ReadContext,
  places: readonly ChatPlace[],
  query: string | undefined,
  cost: (result: SearchResult) => number,
  limit: { readonly budget: number; readonly floor?: number } = { budget: CHAT_BUDGET_TOKENS },
): Promise<{ shown: ChatResult[]; lost: string[] }> {
  const ordered = query === undefined ? startList(places) : await ranked(ctx, places, query);
  // The start list has no floor: one long note would fill every reply until a newer one arrives.
  const shown = fitBudget(ordered, limit.budget, query === undefined ? 0 : limit.floor, cost);
  const tokens = shown.reduce((sum, result) => sum + cost(result), 0);
  await recordTokens(ctx, RECALL_RECORDING.mcp.ledger, { items: 0, tokens });
  const failed = new Set<ChatPlace>();
  for (const place of new Set(shown.map((result) => result.place))) {
    if (readOnlyOf(ctx) || readOnlyOf(place.ctx)) continue;
    const ids = shown.flatMap((result) => (result.place === place ? [result.entry.id] : []));
    const metadata = recallAuditMetadata(query ?? '', ids.length);
    const audit = [recallAuditRow(callerOf(place.ctx), 'recall', undefined, metadata)];
    const record = { goalLog: [], audit, strengthen: strengthenOf(place.ctx, ids) };
    await place.ctx.store.finishRecall(record).catch((err) => {
      place.ctx.signal?.throwIfAborted();
      if (!place.name) throw err;
      // Rows with no audit row are not shown.
      log.warn(`chat app: project ${place.name} is not reachable`, errorFields(err));
      failed.add(place);
    });
  }
  return {
    shown: shown.filter((result) => !failed.has(result.place)),
    lost: places.filter((p) => !p.rows || failed.has(p)).map((p) => p.name),
  };
}
