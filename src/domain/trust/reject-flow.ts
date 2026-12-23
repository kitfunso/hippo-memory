// The reject, unreject and list flow the CLI verbs and the api functions share: the rules and their
// wording live here, and the store's rejections group runs each one in one write. Also what a person's
// removal does to the summaries over the removed row.

import type { StoreWith } from '../../base/ports/store.js';
import { normalizeValueForRejection } from '../../base/records/rejection-digest.js';
import type { AppliedRejection, LiftedRejection } from '../../base/ports/store/rejections.js';
import type { RejectedValueRow } from '../../base/ports/store/rejections.js';
import type { MemoryId } from '../../base/memory/memory-id.js';
import { DAG_LEVEL, type MemoryEntry } from '../../base/memory/entry.js';
import { RejectedValueError } from '../../base/errors/api-errors.js';
import type { EntryCursor } from '../../base/ports/store/types.js';
import { READ_PAGE_ROWS } from '../../base/util/pages.js';
import type { EntryTarget } from '../../base/ports/store/entry-writes.js';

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
  store: StoreWith<'rejections', 'dagReads' | 'dormant'>,
  opts: RejectFlowOptions,
): Promise<RejectFlowResult> {
  assertRejectOpts(opts);
  const by = { tenantId: opts.tenantId, actor: opts.actor, ownScope: opts.ownScope ?? null };
  return removingUnderSummaries(store, by, () =>
    store.rejections.apply({
      ...by,
      reason: opts.reason,
      memoryId: opts.memoryId,
      value: opts.value,
    }),
  );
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
type AboveStore = StoreWith<never, 'dagReads' | 'dormant'>;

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
  // A summary's children share its scope, so a restricted one must be read as that scope's owner.
  const walk = { depth: 1, admit: { ownScope: summary.scope ?? undefined } };
  const found = await store.dagReads?.summaryWithDescendants(by.tenantId, summary.id, walk);
  // As admin: sleep wrote the summary, so it records no writer a member could match.
  await store.entryWrites.forget({ ...by, role: 'admin', id: summary.id });
  for (const child of found?.levels[0] ?? []) {
    try {
      await store.entryWrites.writeEntry({
        entry: { ...child, dagParentId: null },
        actor: by.actor,
      });
    } catch (err) {
      // A rejected text stays as it is: it only misses the next summary.
      if (!(err instanceof RejectedValueError)) throw err;
    }
  }
}

/** The summary each live or dormant row sits under, by row id. */
async function parentLinks(store: AboveStore, by: Remover): Promise<Map<string, string>> {
  const links = new Map<string, string>();
  const note = (row: { id: string; dagParentId?: string | null }): void => {
    if (row.dagParentId) links.set(row.id, row.dagParentId);
  };
  for (let after: EntryCursor | undefined; ;) {
    const page = await store.entriesWhere(
      { tenantId: by.tenantId },
      { limit: READ_PAGE_ROWS, after },
    );
    page.entries.forEach(note);
    if (page.next === null) break;
    after = page.next;
  }
  const all = { limit: Number.MAX_SAFE_INTEGER };
  (await store.dormant?.list(by.tenantId, by.ownScope, all))?.forEach(note);
  return links;
}

/** Runs a removal that may take rows it cannot name beforehand, as a reject's sweep does, then
 * drops the summaries over every row it took. */
export async function removingUnderSummaries<T>(
  store: AboveStore,
  by: Remover,
  remove: () => Promise<T>,
): Promise<T> {
  const before = await parentLinks(store, by);
  const result = await remove();
  const after = await parentLinks(store, by);
  const taken = [...before].filter(([id]) => !after.has(id));
  await forgetSummariesAbove(
    store,
    by,
    taken.map(([, parentId]) => parentId),
  );
  return result;
}
