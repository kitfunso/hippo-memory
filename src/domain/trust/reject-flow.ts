// The reject, unreject and list flow the CLI verbs and the api functions share: the rules and their
// wording live here, and the store's rejections group runs each one in one write. Also what a person's
// removal does to the summaries over the removed row.

import type { StoreWith } from '../../base/ports/store.js';
import { normalizeValueForRejection } from '../../base/records/rejection-digest.js';
import type { AppliedRejection, LiftedRejection } from '../../base/ports/store/rejections.js';
import type { RejectedValueRow } from '../../base/ports/store/rejections.js';
import type { MemoryId } from '../../base/memory/memory-id.js';
import { DAG_LEVEL, type MemoryEntry } from '../../base/memory/entry.js';
import { NotFoundError } from '../../base/errors/api-errors.js';
import type { EntryCursor } from '../../base/ports/store/types.js';
import { READ_PAGE_ROWS } from '../../base/util/pages.js';
import type {
  EntryTarget,
  RemovedAlongside,
  RemovedRows,
  RowRemovalWrite,
} from '../../base/ports/store/entry-writes.js';

export interface RejectFlowOptions {
  tenantId: string;
  actor: string;
  reason: string;
  /** By-id form: reject the CURRENT content of an existing memory. */
  memoryId?: MemoryId;
  /** Pre-emptive form: reject a value not currently stored (or already gone). */
  value?: string;
  /**
   * The caller's own personal scope: the only personal rows the sweep may remove. Unset (the CLI)
   * skips every personal row.
   */
  ownScope?: string;
}

export type RejectFlowResult = AppliedRejection;

function assertRejectOpts(opts: RejectFlowOptions): void {
  if (!opts.reason.trim()) {
    throw new Error(
      'reject requires a non-empty --reason (the tombstone stores no content; reason is its only identity).',
    );
  }
  if (opts.memoryId === undefined && opts.value === undefined) {
    throw new Error('reject requires either a memory id or --value.');
  }
  if (opts.memoryId !== undefined && opts.value !== undefined) {
    // Enforced here, not only in the CLI parser, so a direct api caller passing both is refused
    // instead of silently getting the memoryId path with `value` ignored.
    throw new Error('reject accepts either a memory id or --value, not both.');
  }
  if (opts.value !== undefined && normalizeValueForRejection(opts.value).length === 0) {
    // Direct api callers can pass strings the CLI flag parser would refuse; an empty-normalized
    // tombstone would refuse nothing and pollute the listing.
    throw new Error('reject --value requires non-empty content.');
  }
}

/**
 * `hippo reject` and `api.reject`: refuses a bad request, then tombstones the value and removes
 * every row in reach that holds it.
 */
export async function rejectValue(
  store: StoreWith<'rejections', 'dormant'>,
  opts: RejectFlowOptions,
): Promise<RejectFlowResult> {
  assertRejectOpts(opts);
  const by = { tenantId: opts.tenantId, actor: opts.actor, ownScope: opts.ownScope ?? null };
  const apply = () =>
    store.rejections.apply({
      ...by,
      reason: opts.reason,
      memoryId: opts.memoryId,
      value: opts.value,
    });
  return removingUnderSummaries(store, by, apply, (applied) => applied.removedIds);
}

export type UnrejectOutcome = LiftedRejection;

export interface UnrejectOptions {
  readonly tenantId: string;
  readonly digestOrPrefix: string;
  readonly actor: string;
}

/**
 * `hippo unreject` and `api.unreject`: lifts the one tombstone a digest or prefix names. The only
 * way to allow a rejected value again.
 */
export async function unrejectValue(
  store: StoreWith<'rejections'>,
  { tenantId, digestOrPrefix, actor }: UnrejectOptions,
): Promise<UnrejectOutcome> {
  // A blank prefix would match every digest and list the whole tombstone set as ambiguous.
  if (digestOrPrefix.trim().length === 0) {
    return { status: 'not_found' };
  }
  return store.rejections.lift(tenantId, digestOrPrefix, actor);
}

/** `hippo rejections` / `api.listRejections` — list tombstones for a tenant. */
export function listRejectionsForTenant(
  store: StoreWith<'rejections'>,
  tenantId: string,
): Promise<RejectedValueRow[]> {
  return store.rejections.list(tenantId);
}

/** Who removed the fact under the summaries. */
export type Remover = Pick<EntryTarget, 'tenantId' | 'actor' | 'ownScope'>;

/** The stores a removal's walk needs; it does less on one that lacks an optional group. */
type AboveStore = StoreWith<never, 'dormant'>;

// Summaries sit two levels above a fact; the bound only stops a bad link.
const MAX_LEVELS_ABOVE = 8;

/** Only what sleep wrote and no person pinned or edited. */
function isGeneratedSummary(row: MemoryEntry): boolean {
  const generated = row.tags.includes('dag-summary') || row.tags.includes('dag-entity-profile');
  return (
    generated && row.dagLevel >= DAG_LEVEL.topic && !row.pinned && row.confidence !== 'verified'
  );
}

/** A summary quotes its facts, so forgetting one removes every generated summary above it, at
 * once and with no model; the rows left under each go free for a later sleep to summarize. */
export async function forgetSummariesAbove(
  store: AboveStore,
  by: Remover,
  parentIds: ReadonlyArray<string | null | undefined>,
): Promise<void> {
  const seen = new Set<string>();
  let ids = parentIds.filter((id): id is string => !!id);
  for (let level = 0; level < MAX_LEVELS_ABOVE && ids.length > 0; level++) {
    for (const id of ids) seen.add(id);
    const rows = await store.entriesByIds(ids, by.tenantId);
    for (const row of rows.filter(isGeneratedSummary)) await forgetOneSummary(store, by, row);
    ids = [...new Set(rows.flatMap((row) => row.dagParentId ?? []))].filter((id) => !seen.has(id));
  }
}

async function forgetOneSummary(
  store: AboveStore,
  by: Remover,
  summary: MemoryEntry,
): Promise<void> {
  try {
    // As admin: sleep wrote the summary, so it records no writer a member could match. The store
    // frees the rows under it.
    await store.entryWrites.forget({ ...by, role: 'admin', id: summary.id });
  } catch (err) {
    // Another removal of a fact under it got there first.
    if (!(err instanceof NotFoundError)) throw err;
  }
}

/** Removes the row with the summaries over it and over each fact that goes with it. */
export async function removeRow(
  store: AboveStore,
  removal: RowRemovalWrite,
  dagParentId: string | null | undefined,
): Promise<RemovedAlongside> {
  const done = await removeInStore(store.entryWrites, removal);
  const parents = [dagParentId, ...done.alongside.map((row) => row.dagParentId)];
  // Nobody named the summaries, so the removal's own flag stays with its row.
  const { tenantId, actor, ownScope, unasked } = removal;
  const by = { tenantId, actor, ownScope, unasked };
  await forgetSummariesAbove(store, by, parents);
  return done;
}

/** Removes a faded row for good with the summaries over it and over each fact that goes with it;
 * null when no such row is in reach. `named` marks the words of a row that a person named. */
export async function removeDormantRow(
  store: AboveStore,
  by: Remover,
  row: { readonly id: string; readonly dagParentId?: string },
  named?: true,
): Promise<RemovedRows | null> {
  const { dormant } = store;
  if (!dormant) return null;
  const at = [by.tenantId, by.ownScope, row.id, by.actor] as const;
  const gone = await removingUnderSummaries(store, by, async () =>
    dormant.forgetNaming
      ? dormant.forgetNaming(...at, named)
      : (await dormant.forget(...at)) && { whole: [], alongside: [] },
  );
  if (!gone) return null;
  await forgetSummariesAbove(store, by, [row.dagParentId]);
  return gone;
}

async function removeInStore(
  writes: AboveStore['entryWrites'],
  removal: RowRemovalWrite,
): Promise<RemovedAlongside> {
  if (writes.remove) return writes.remove(removal);
  const { reason } = removal;
  if (reason !== undefined) {
    return { archivedAt: await writes.archiveRaw({ ...removal, reason }), alongside: [] };
  }
  await writes.forget(removal);
  return { alongside: [] };
}

async function hasGeneratedSummary(
  store: AboveStore,
  tenantId: Remover['tenantId'],
): Promise<boolean> {
  for (const tag of ['dag-summary', 'dag-entity-profile']) {
    const page = await store.entriesWhere({ tenantId, tag }, { limit: 1 });
    if (page.entries.length > 0) return true;
  }
  return false;
}

/** The summary each row that can have one sits under, by row id: facts and topic summaries, live
 * or dormant. */
async function parentLinks(store: AboveStore, by: Remover): Promise<Map<string, string>> {
  const links = new Map<string, string>();
  const note = (row: { id: string; dagParentId?: string | null }): void => {
    if (row.dagParentId) links.set(row.id, row.dagParentId);
  };
  for (const tag of ['extracted', 'dag-summary']) {
    for (let after: EntryCursor | undefined; ;) {
      const filter = { tenantId: by.tenantId, tag };
      const page = await store.entriesWhere(filter, { limit: READ_PAGE_ROWS, after });
      page.entries.forEach(note);
      if (page.next === null) break;
      after = page.next;
    }
  }
  (await dormantRows(store, by)).forEach(note);
  return links;
}

async function dormantRows(store: AboveStore, by: Remover) {
  const all = { limit: Number.MAX_SAFE_INTEGER };
  return (await store.dormant?.list(by.tenantId, by.ownScope, all)) ?? [];
}

/** Which of `ids` are neither live nor dormant now. */
async function goneRows(store: AboveStore, by: Remover, ids: string[]): Promise<string[]> {
  const live = await store.entriesByIds(ids, by.tenantId);
  const kept = new Set([...live, ...(await dormantRows(store, by))].map((row) => row.id));
  return ids.filter((id) => !kept.has(id));
}

/** Runs a removal that may take rows it cannot name beforehand, as a reject's sweep does, then
 * drops the summaries over every row it took; `removedIds` saves reading for them again. */
export async function removingUnderSummaries<T>(
  store: AboveStore,
  by: Remover,
  remove: () => Promise<T>,
  removedIds?: (result: T) => readonly string[],
): Promise<T> {
  if (!(await hasGeneratedSummary(store, by.tenantId))) return remove();
  const links = await parentLinks(store, by);
  const result = await remove();
  const taken = removedIds?.(result) ?? (await goneRows(store, by, [...links.keys()]));
  await forgetSummariesAbove(
    store,
    by,
    taken.map((id) => links.get(id)),
  );
  return result;
}
