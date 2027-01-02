// Forget a memory, and reject or unreject a value so it cannot be stored again.

import {
  BadRequestError,
  memoryNotFoundText,
  NotFoundError,
} from '../../base/errors/api-errors.js';
import { rawRemovalRefusal } from '../../base/errors/raw-append-only.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import {
  listRejectionsForTenant,
  rejectValue,
  removeRow,
  unrejectValue,
  type RejectFlowResult,
  type UnrejectOutcome,
} from '../../domain/trust/reject-flow.js';
import type { RejectedValueRow } from '../../base/ports/store/rejections.js';
import { requireHostAdmin, type Context, type ContextWith } from '../types.js';
import { admitRowWrite } from '../project-write-gate.js';
import { memoryGet } from './memories.js';
import { removeChatCopies, type PinSparing } from './forget-copies.js';
import { reportRemoval, type RemovalReport } from './removal.js';
import { canReadScope, personalScopeOf, scopeReaderOf } from '../../base/scope/recall-scope.js';
import type { MemoryId } from '../../base/memory/memory-id.js';

export interface ForgetResult extends RemovalReport {
  ok: true;
  id: string;
}
/** Delete a memory by id, with the merged memories, facts and shared copies made from it; a copy a
 * person promoted stays, and the reply names it, as it does a pinned copy under `sparePinned`. Write
 * rights are checked inside the delete's write scope: a row out of reach answers as not found, and a
 * reached row the caller may not change answers 403. */
export async function forget(
  ctx: Context,
  id: string,
  { sparePinned }: PinSparing = {},
): Promise<ForgetResult> {
  const started = ctx.infra.clock().getTime();
  await admitRowWrite(ctx, id);
  const by = { tenantId: ctx.tenantId, actor: ctx.actor.subject, ...scopeReaderOf(ctx.actor) };
  const [row] = await ctx.store.entriesByIds([id], ctx.tenantId);
  const removal = { ...by, id, named: true } as const;
  const { alongside, marked } = await removeRow(ctx.store, removal, row?.dagParentId);
  const gone = row ? [row] : [];
  const report = await reportRemoval(ctx, gone, alongside, {
    promoted: 'keep',
    sparePinned,
    marked: marked && row,
    chat: await removeChatCopies(ctx, row, started, { sparePinned }),
  });
  return { ok: true, id, ...report };
}

/** The row `forget`, or with `archive` `rawArchive`, would remove now; throws the refusal that
 * call would throw. Reads only. */
export async function removalTarget(
  ctx: Context,
  id: string,
  archive: boolean,
): Promise<MemoryEntry> {
  const entry = await memoryGet(ctx, id);
  if (entry === null) throw new NotFoundError(memoryNotFoundText(id));
  const refusal = rawRemovalRefusal(entry, archive);
  if (refusal !== null) throw refusal;
  return entry;
}

// Reject administration is Context-based and tenant-checked; it shares one transaction flow with
// `hippo reject` via src/domain/trust/reject-flow.ts.

export interface RejectOptions {
  /** By-id form: reject the CURRENT content of an existing memory. */
  memoryId?: MemoryId;
  /** Pre-emptive form: reject a value not currently stored (or already gone). */
  value?: string;
  /** Required — the tombstone stores no content; reason is its only identity. */
  reason: string;
}

export interface RejectResult extends RemovalReport {
  digest: string;
  removedIds: string[];
}

/** Tombstones a value's normalized digest so a matching write is refused everywhere until
 * `unreject`; pass exactly one of `memoryId` or `value`. `memoryId` also removes every live
 * tenant row with that digest (not others' personal rows); `reason` is required. Throws on an
 * unknown id or both/neither. Rejecting a row with a lead-in by id refuses that lead-in only; `value`
 * rejects the text with any lead-in. */
export async function reject(
  ctx: ContextWith<'rejections'>,
  opts: RejectOptions,
): Promise<RejectResult> {
  if (opts.memoryId !== undefined) {
    // Tenant scope: same not-found-shaped denial as forget/promote; rejectValue tenant-checks too,
    // but pre-checking keeps the error message consistent.
    const entry = await memoryGet(ctx, opts.memoryId);
    if (entry === null || !canReadScope(ctx.actor, entry.scope)) {
      throw new NotFoundError(memoryNotFoundText(opts.memoryId));
    }
  }
  const { digest, removedIds, report } = await applyReject(ctx, opts);
  return { digest, removedIds, ...report };
}

/** What a reject did, with the rows named instead of returned whole. */
export type RejectReport = Omit<RejectFlowResult, 'removedRows'> & RemovalReport;

/** `hippo reject` on the host: every row it removed and the rows that kept their other texts. A
 * personal row by id answers with the personal refusal rather than reject's not-found, as the
 * operator can see that row. */
export async function rejectOnHost(
  ctx: ContextWith<'rejections'>,
  opts: RejectOptions,
): Promise<RejectReport> {
  requireHostAdmin(ctx, 'Rejecting with the removal report');
  const { report, ...applied } = await applyReject(ctx, opts);
  return { ...applied, ...report };
}

async function applyReject(
  ctx: ContextWith<'rejections'>,
  opts: RejectOptions,
): Promise<Omit<RejectFlowResult, 'removedRows'> & { readonly report: RemovalReport }> {
  const { removedRows, ...applied } = await rejectValue(ctx.store, {
    tenantId: ctx.tenantId,
    actor: ctx.actor.subject,
    reason: opts.reason,
    memoryId: opts.memoryId,
    value: opts.value,
    ownScope: personalScopeOf(ctx.actor) ?? undefined,
  });
  const { whole = [], alongside = [] } = removedRows ?? {};
  return { ...applied, report: await reportRemoval(ctx, whole, alongside, { promoted: 'remove' }) };
}

/** Lifts the tombstone a digest or unambiguous prefix names, as the caller; a blank one, no
 * match or several come back as the outcome, so a caller can list the candidates. */
export function liftRejection(
  ctx: ContextWith<'rejections'>,
  digestOrPrefix: string,
): Promise<UnrejectOutcome> {
  return unrejectValue(ctx.store, {
    tenantId: ctx.tenantId,
    digestOrPrefix,
    actor: ctx.actor.subject,
  });
}

/** Every tombstone of the caller's tenant. */
export function listRejections(ctx: ContextWith<'rejections'>): Promise<RejectedValueRow[]> {
  return listRejectionsForTenant(ctx.store, ctx.tenantId);
}

/** Deletes a tombstone by exact digest or unambiguous prefix, so the text can be saved again. It
 * brings back no removed memory. Throws on blank, no match or several. */
export async function unreject(ctx: ContextWith<'rejections'>, digestOrPrefix: string) {
  const outcome = await liftRejection(ctx, digestOrPrefix);
  if (outcome.status === 'not_found') {
    throw new NotFoundError(`no rejected value matches: ${digestOrPrefix}`);
  }
  if (outcome.status === 'ambiguous') {
    throw new BadRequestError(
      `"${digestOrPrefix}" matches ${outcome.candidates.length} tombstones; use a longer prefix`,
    );
  }
  return { ok: true, digest: outcome.digest };
}
