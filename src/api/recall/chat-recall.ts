// What a chat app may read from this PC: the notes chat apps saved, and nothing else.

import type { HippoConfig } from '../../base/config/config.js';
import { CHAT_SOURCE_PREFIX, EXTRACTED_TAG, type MemoryEntry } from '../../base/memory/entry.js';
import { isRetired } from '../../base/memory/merged-row.js';
import type { StoreWith } from '../../base/ports/store.js';
import type { EntryNarrowing } from '../../base/ports/store/reports.js';
import type { EntryPage } from '../../base/ports/store/types.js';
import type { SearchResult } from '../../base/rank/search-types.js';
import type { ProjectIdentity } from '../../base/scope/project-identity.js';
import type { ChatAppSlug } from '../../host/chat-connections.js';
import { READ_PAGE_ROWS } from '../../base/util/pages.js';
import { detectSecret } from '../../base/util/secret-detect.js';
import { UNTRUSTED_ORIGIN_TAG } from '../../base/util/trust-tags.js';
import { fitBudget } from '../../domain/search/finalize.js';
import { hybridSearch, vectorSourceOf } from '../../domain/search/hybrid.js';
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
type ProjectStore = StoreWith<never, 'connectorWrites' | 'vectors' | 'graphReads'>;

/** A project the person picked: the name the app sees, the identity its rows are judged by, its own store. */
export interface ChatProject {
  readonly name: string;
  readonly identity: ProjectIdentity;
  readonly open: () => Promise<{ store: ProjectStore; config: HippoConfig }>;
}

/** The chat app on the other end of an MCP call, and what the person picked for it. */
export interface ChatApp {
  readonly slug: ChatAppSlug;
  readonly projects: readonly ChatProject[];
}

/** The most notes a chat app reads, newest first; a hidden row uses none of it. */
export const CHAT_PLACE_CAP = 5000;
const CHAT_BUDGET_TOKENS = 1500;

/** A chat app's own note: no project, no scope, not replaced or invalidated, and nothing that reads as a secret. */
const chatNote = (row: MemoryEntry) =>
  row.source.startsWith(CHAT_SOURCE_PREFIX) &&
  row.tags.includes(UNTRUSTED_ORIGIN_TAG) &&
  row.originProject === '' &&
  row.scope === null &&
  !isRetired(row) &&
  !detectSecret(row).flagged;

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

/** The notes this app may see, newest first. */
export async function readChatNotes(ctx: ReadContext): Promise<MemoryEntry[]> {
  const retired = await retiredThroughCopies(ctx);
  const shows = (row: MemoryEntry) => !retired.has(row.id) && chatNote(row);
  const filter = { sourcePrefix: CHAT_SOURCE_PREFIX, origins: [''], live: true } as const;
  const kept: MemoryEntry[] = [];
  for await (const rows of pages(ctx, filter)) {
    const passed = rows.filter(shows);
    // A fact goes out only while its source note would: the source may have been replaced since.
    const ids = passed.flatMap((row) => row.extractedFrom ?? []);
    const sources = ids.length ? await ctx.store.entriesByIds(ids, ctx.tenantId) : [];
    const open = new Set(sources.filter(shows).map((row) => row.id));
    kept.push(...passed.filter((row) => !row.extractedFrom || open.has(row.extractedFrom)));
    if (kept.length >= CHAT_PLACE_CAP) break;
  }
  // Dedup can hand a note the person's own tags; only the outside-text mark goes out.
  return kept.slice(0, CHAT_PLACE_CAP).map((row) => ({ ...row, tags: [UNTRUSTED_ORIGIN_TAG] }));
}

/** What a session starts from: pinned notes first, then the newest. */
function startList(notes: readonly MemoryEntry[]): SearchResult[] {
  const unscored = { score: 0, bm25: 0, cosine: 0, tokens: 0 };
  return notes
    .map((entry) => ({ ...unscored, entry }))
    .sort(
      ({ entry: a }, { entry: b }) => +b.pinned - +a.pinned || b.created.localeCompare(a.created),
    );
}

/** The notes shown within the chat budget, ranked for `query` or else the start list, recorded as any recall is. */
export async function showChatNotes(
  ctx: ReadContext,
  notes: MemoryEntry[],
  query: string | undefined,
  cost: (result: SearchResult) => number,
): Promise<SearchResult[]> {
  const { infra, signal, config } = ctx;
  const ordered =
    query === undefined
      ? startList(notes)
      : await hybridSearch(query, notes, {
          source: vectorSourceOf({ ...ctx, embedderFor: infra.embedderFor }),
          now: infra.clock(),
          budget: Infinity,
          mmr: false,
          runtime: config.runtime,
          signal,
        });
  // The start list has no floor: one long note would fill every reply until a newer one arrives.
  const floor = query === undefined ? 0 : undefined;
  const shown = fitBudget(ordered, CHAT_BUDGET_TOKENS, floor, cost);
  // The MCP transport books the start list's tokens itself; a search books its own.
  if (query !== undefined) {
    const tokens = shown.reduce((sum, result) => sum + cost(result), 0);
    await recordTokens(ctx, RECALL_RECORDING.mcp.ledger, { items: 0, tokens });
  }
  if (readOnlyOf(ctx) || shown.length === 0) return shown;
  const ids = shown.map((result) => result.entry.id);
  const metadata = recallAuditMetadata(query ?? '', ids.length);
  const audit = [recallAuditRow(callerOf(ctx), 'recall', undefined, metadata)];
  await ctx.store.finishRecall({ goalLog: [], audit, strengthen: strengthenOf(ctx, ids) });
  return shown;
}
