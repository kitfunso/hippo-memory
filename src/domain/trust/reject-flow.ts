// The reject, unreject and list flow the CLI verbs and the api functions share: the rules and their
// wording live here, and the store's rejections group runs each one in one write. Also what a person's
// removal does to the summaries over the removed row.

import type { StoreWith } from '../../base/ports/store.js';
import { normalizeValueForRejection } from '../../base/records/rejection-digest.js';
import type { AppliedRejection, LiftedRejection } from '../../base/ports/store/rejections.js';
import type { RejectedValueRow } from '../../base/ports/store/rejections.js';
import type { MemoryId } from '../../base/memory/memory-id.js';
import { DAG_LEVEL } from '../../base/memory/entry.js';
import { isSuperseded } from '../../base/memory/liveness.js';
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
  store: StoreWith<'rejections', 'dagReads'>,
  opts: RejectFlowOptions,
): Promise<RejectFlowResult> {
  assertRejectOpts(opts);
  const by = { tenantId: opts.tenantId, actor: opts.actor, ownScope: opts.ownScope ?? null };
  // Read before the sweep removes the row. A reject by value names no row, so no summary here.
  const named = opts.memoryId === undefined ? [] : [opts.memoryId];
  const [row] = await store.entriesByIds(named, opts.tenantId);
  const applied = await store.rejections.apply({
    ...by,
    reason: opts.reason,
    memoryId: opts.memoryId,
    value: opts.value,
  });
  await forgetEmptiedSummaries(store, by, row?.dagParentId);
  return applied;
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

/** Who removed the row under the summary. */
export type Remover = Pick<EntryTarget, 'tenantId' | 'actor' | 'ownScope'>;

/** Forgets summary `parentId` if it has no current row under it. Call it only after a person's
 * removal: a summary whose facts faded or were replaced keeps its text. */
export async function forgetEmptiedSummaries(
  store: StoreWith<never, 'dagReads'>,
  by: Remover,
  parentId: string | null | undefined,
): Promise<void> {
  if (!parentId || store.dagReads === undefined) return;
  const [summary] = await store.entriesByIds([parentId], by.tenantId);
  if (!summary || summary.dagLevel < DAG_LEVEL.topic) return;
  // A summary's children share its scope, so a restricted one must be read as that scope's owner.
  const walk = { depth: 1, admit: { ownScope: summary.scope ?? undefined } };
  const found = await store.dagReads.summaryWithDescendants(by.tenantId, parentId, walk);
  if (!found) return;
  if (found.levels[0]?.some((child) => !isSuperseded(child))) return;
  // As admin: sleep wrote the summary, so it records no writer a member could match.
  await store.entryWrites.forget({ ...by, role: 'admin', id: parentId });
  await forgetEmptiedSummaries(store, by, summary.dagParentId);
}
