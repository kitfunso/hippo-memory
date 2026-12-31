// Quarantine review: list, approve, edit, merge and reject held memories.

import { changedSources, refuseChangedSource } from './review-source.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  memoryNotFoundText,
  NotFoundError,
} from '../../base/errors/api-errors.js';
import { withoutCaptureTags, type MemoryEntry } from '../../base/memory/entry.js';
import type { QuarantineRefusal } from '../../base/ports/store.js';
import {
  MEMBER_REVIEW_KINDS,
  promotionSourceOf,
  reviewKindOf,
  type PromotionSource,
  type ReviewKind,
} from '../../base/records/review-kind.js';
import { canReadScope, mayReview, reviewerReaches } from '../../base/scope/recall-scope.js';
import { assertNever } from '../../base/util/assert-never.js';
import { StoreNotPortedError } from '../../base/util/store-blocked.js';
import { vetSecrets } from '../../base/util/secret-detect.js';
import type { KeysetPosition } from '../../base/util/keyset.js';
import {
  detectInstruction,
  detectInstructionIn,
  instructionIn,
  UNTRUSTED_ORIGIN_TAG,
  untrustedField,
  untrustedKind,
  type UntrustedKind,
} from '../../domain/trust/instruction-detect.js';
import { keysetPages } from '../pages.js';
import { truncateCodePointSafe } from '../../base/util/limits.js';
import { reportRemoval, type RemovalReport } from '../memories/removal.js';
import { notePrivateRead } from '../private-reads.js';
import { admitOriginWrite, admitRowWrite } from '../project-write-gate.js';
import type { Actor, ContextWith } from '../types.js';
import {
  QUARANTINE_LIST_LIMIT,
  type QuarantinedMemory,
  type RejectedTextMark,
  QuarantineEditOutcome,
  QuarantineMergeOutcome,
  QuarantineStatus,
} from '../../base/ports/store/quarantine.js';
import { ownLeadIn } from '../../base/util/beside-line.js';

export interface QuarantineListItem {
  id: string;
  originalScope: string | null;
  reason: string;
  status: QuarantineStatus;
  quarantinedAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  kind: ReviewKind;
  contentPreview: string;
  /** The held memory's lead-in, cut like the content; absent when it has none. */
  leadInPreview?: string;
  /** The whole held text, set by `fullText`; absent on another person's personal row. */
  content?: string;
  /** The whole lead-in, set like `content`; absent when the memory has none. */
  leadIn?: string;
  /** Set when the held row is untrusted, so a text reader frames it. */
  untrusted?: UntrustedKind;
  /** What a held promotion was made from. */
  source?: PromotionSource;
  /** A held merge or promotion whose sources changed since it was held; absent otherwise. */
  sourceChanged?: true;
}

const QUARANTINE_PREVIEW_CHARS = 200;

type ReviewContext = ContextWith<'quarantine', 'captures'>;

function requireReviewer(ctx: ContextWith<'quarantine'>, verb: string): void {
  if (!mayReview(ctx.actor)) throw new ForbiddenError(`Only an admin key can ${verb}`);
}

/** The record to decide: null when the tenant has none, undefined when the store cannot read one.
 * Another person's personal row answers as a missing one. */
async function reviewable(
  ctx: ContextWith<'quarantine'>,
  id: string,
  refusal = `not quarantined: ${id}`,
): Promise<QuarantinedMemory | null | undefined> {
  const record = await ctx.store.quarantine.readQuarantined?.(ctx.tenantId, id);
  if (record && !canReadScope(ctx.actor, record.originalScope)) {
    throw new NotFoundError(refusal);
  }
  return record;
}

/** Refuses a flagged note whose owner is the actor, or that records none. A connector row's owner is
 * the Slack or GitHub account, so its author can approve it here. */
function refuseOwnFlagged(actor: Actor, record: QuarantinedMemory, held: MemoryEntry): void {
  if (reviewKindOf(record.reason) !== 'instruction') return;
  if (held.owner === null || !actor.owner) {
    throw new ForbiddenError(`memory ${held.id} records no writer: ask an admin`);
  }
  if (held.owner === actor.owner) {
    throw new ForbiddenError(`memory ${held.id} is your own flagged note: ask another reviewer`);
  }
}

function memberDecides(actor: Actor, record: QuarantinedMemory): boolean {
  return (
    reviewerReaches(actor, record.originalScope) &&
    MEMBER_REVIEW_KINDS.has(reviewKindOf(record.reason))
  );
}

/** What a reviewer who is not an admin passes before a verb; an admin passes at once. */
async function admitReviewer(
  ctx: ContextWith<'quarantine'>,
  id: string,
  record: QuarantinedMemory | null | undefined,
  verb: 'approve' | 'reject' | 'edit',
  refusal = `not quarantined: ${id}`,
): Promise<void> {
  if (ctx.actor.role === 'admin') return;
  // Never decide a row whose record cannot be read.
  if (record === undefined) {
    throw new StoreNotPortedError(ctx.store.kind, 'quarantine.readQuarantined');
  }
  if (record === null || !memberDecides(ctx.actor, record)) throw new NotFoundError(refusal);
  const [held] = await ctx.store.entriesByIds([id], ctx.tenantId);
  if (!held) throw new NotFoundError(refusal);
  // Not admitRowWrite: a held row sits in its quarantine scope, so no member reaches it there.
  await admitOriginWrite(ctx, held.originProject);
  if (verb !== 'reject') refuseOwnFlagged(ctx.actor, record, held);
}

/** A tenant's quarantined memories, newest first; admin or a reviewer of their scopes. Default
 * `status` is 'pending' (the review queue). `fullText` adds each whole text, never that of another
 * person's personal row. */
export async function quarantineList(
  ctx: ReviewContext,
  opts: {
    status?: QuarantineStatus | 'all';
    limit?: number;
    after?: KeysetPosition;
    fullText?: boolean;
    /** Rows the caller shows; a cursor read asks for one more. */
    shown?: number;
  } = {},
): Promise<QuarantineListItem[]> {
  requireReviewer(ctx, 'read the review queue');
  const status = opts.status ?? 'pending';
  const admin = ctx.actor.role === 'admin';
  const rows = admin
    ? await ctx.store.quarantine.listQuarantined(ctx.tenantId, {
        status,
        limit: opts.limit,
        after: opts.after,
      })
    : await reviewerRows(ctx, status, opts.limit ?? QUARANTINE_LIST_LIMIT, opts.after);
  const reach = (row: QuarantinedMemory) => canReadScope(ctx.actor, row.originalScope);
  // The answer shows held text, so a note saved from this session keeps its scope.
  const withText = rows
    .slice(0, opts.shown)
    .filter((row) => reach(row) && (row.content || row.leadIn));
  await notePrivateRead(
    ctx,
    // A held row keeps the text it came with, also after an edit replaced it, so its source scope counts.
    withText.flatMap((row) => [
      { scope: row.originalScope },
      { scope: promotionSourceOf(row.reason)?.scope },
    ]),
  );
  const changed = await changedSources(ctx, rows);
  return rows.map((row) => {
    const item = listItem(row, reach(row), opts.fullText);
    Object.assign(item, untrustedField(row.tags ?? []));
    if (changed.has(row.memoryId)) item.sourceChanged = true;
    return item;
  });
}

/** Pages of the tenant's review records, newest first, whoever may decide them. */
export function recordPages(
  ctx: ContextWith<'quarantine'>,
  status: QuarantineStatus | 'all',
  start?: KeysetPosition,
) {
  return keysetPages(async (after) => {
    ctx.signal?.throwIfAborted();
    const rows = await ctx.store.quarantine.listQuarantined(ctx.tenantId, {
      status,
      limit: QUARANTINE_LIST_LIMIT,
      after,
    });
    const last = rows.length < QUARANTINE_LIST_LIMIT ? undefined : rows.at(-1);
    return { rows, next: last ? { key: last.quarantinedAt, id: last.memoryId } : null };
  }, start);
}

// SHORTCUT: reads the queue in pages of 100 and filters here; a store-side scope filter if a queue gets long.
async function reviewerRows(
  ctx: ContextWith<'quarantine'>,
  status: QuarantineStatus | 'all',
  limit: number,
  start?: KeysetPosition,
): Promise<QuarantinedMemory[]> {
  const kept: QuarantinedMemory[] = [];
  for await (const page of recordPages(ctx, status, start)) {
    kept.push(...page.rows.filter((row) => memberDecides(ctx.actor, row)));
    if (kept.length >= limit) break;
  }
  return kept.slice(0, limit);
}

/** A record as the queue shows it; out of the reader's reach it carries none of the text. */
function listItem(row: QuarantinedMemory, reach: boolean, fullText?: boolean): QuarantineListItem {
  const content = reach ? (row.content ?? '') : '';
  const leadIn = reach ? row.leadIn : undefined;
  const item: QuarantineListItem = {
    id: row.memoryId,
    originalScope: row.originalScope,
    reason: row.reason,
    status: row.status,
    quarantinedAt: row.quarantinedAt,
    decidedAt: row.decidedAt,
    decidedBy: row.decidedBy,
    kind: reviewKindOf(row.reason),
    contentPreview: truncateCodePointSafe(content, QUARANTINE_PREVIEW_CHARS),
  };
  if (leadIn) item.leadInPreview = truncateCodePointSafe(leadIn, QUARANTINE_PREVIEW_CHARS);
  const source = promotionSourceOf(row.reason);
  if (source) item.source = source;
  if (fullText && reach) {
    item.content = content;
    if (leadIn) item.leadIn = leadIn;
  }
  return item;
}

function refusalError(id: string, refusal: QuarantineRefusal): Error {
  if (refusal.outcome === 'not_quarantined') return new NotFoundError(`not quarantined: ${id}`);
  return new ConflictError(`${id} is already ${refusal.status}`);
}

/** Release a quarantined memory to its original scope. The scope guard refuses a row
 * moved since (mirrors dormantRestore). A promotion answers where it went live, and an edit takes
 * the shared copy of the text it replaced. */
export async function quarantineApprove(
  ctx: ReviewContext,
  id: string,
): Promise<{ promotedTo?: string } & RemovalReport> {
  requireReviewer(ctx, 'approve a quarantined memory');
  const record = await reviewable(ctx, id);
  await admitReviewer(ctx, id, record, 'approve');
  await refuseChangedSource(ctx, record);
  const result = await ctx.store.quarantine.decideQuarantined(
    ctx.tenantId,
    id,
    'approve',
    ctx.actor.subject,
  );
  if (result.outcome === 'approved') {
    const { whole = [], alongside = [] } = result.removed ?? {};
    const report = await reportRemoval(ctx, whole, alongside, { promoted: 'keep', unasked: true });
    if (!record || reviewKindOf(record.reason) !== 'promotion') return report;
    return { ...report, promotedTo: record.originalScope ?? 'company' };
  }
  if (result.outcome === 'scope_moved') {
    throw new ConflictError(`memory ${id} scope changed since quarantine; refusing to approve`);
  }
  throw refusalError(id, result);
}

/** Keep a quarantined memory hidden for good and refuse its text (`mark`). The raw row is untouched
 * (append-only); a copy shared before the memory was held goes. */
export async function quarantineReject(
  ctx: ReviewContext,
  id: string,
): Promise<{ mark?: RejectedTextMark } & RemovalReport> {
  requireReviewer(ctx, 'reject a quarantined memory');
  await admitReviewer(ctx, id, await reviewable(ctx, id), 'reject');
  const result = await ctx.store.quarantine.decideQuarantined(
    ctx.tenantId,
    id,
    'reject',
    ctx.actor.subject,
    ctx.actor.role !== 'admin',
  );
  if (result.outcome !== 'rejected') throw refusalError(id, result);
  const held = await ctx.store.entriesByIds([id], ctx.tenantId);
  const report = await reportRemoval(ctx, held, [], { promoted: 'keep', replaced: true });
  return { ...report, ...(result.mark && { mark: result.mark }) };
}

// One answer for an id the edit cannot find, so a flagged text and a clean one tell a caller the same.
const UNKNOWN_EDIT_ID = 'is not quarantined or could not be read; nothing was changed';
const unknownEditText = (id: string): string => `memory ${id} ${UNKNOWN_EDIT_ID}`;

type EditRefusal = Exclude<QuarantineEditOutcome, { outcome: 'edited' }>;

function editRefusalError(id: string, refusal: EditRefusal, verb = 'edit'): Error {
  switch (refusal.outcome) {
    case 'deleted':
      return new NotFoundError(`memory ${id} was deleted after it was held; nothing was changed`);
    case 'superseded':
      return new ConflictError(
        `memory ${id} was already replaced by ${refusal.supersededBy}; nothing was changed`,
      );
    case 'scope_moved':
      return new ConflictError(`memory ${id} scope changed since quarantine; refusing to ${verb}`);
    case 'not_quarantined':
      return new NotFoundError(`memory ${id} ${UNKNOWN_EDIT_ID}`);
    case 'already_decided':
      return refusalError(id, refusal);
    default:
      return assertNever(refusal);
  }
}

export interface QuarantineEditResult extends RemovalReport {
  edited: string;
  newId: string;
  /** The held memory's lead-in, which the edit keeps; absent when it has none. */
  keptLeadIn?: string;
  /** Set when the kept lead-in came from an untrusted row. */
  keptUntrusted?: UntrustedKind;
  warnings?: string[];
}

/** The successor's tags, screened too: the context line prints them, and `instruction-like` completes
 * "ignore all previous". Only a record read as not an instruction goes without the origin mark. */
function successorTagsOf(held?: MemoryEntry, record?: QuarantinedMemory | null): string[] {
  const tags = held?.tags ?? [];
  const kind = record ? reviewKindOf(record.reason) : null;
  // A lesson's words come from a commit, so its edit stays framed.
  const untrusted = kind === null || kind === 'instruction' || kind === 'lesson';
  return [...new Set(untrusted ? [...tags, UNTRUSTED_ORIGIN_TAG] : tags)];
}

/** The 400 for a held row whose kept lead-in or stored tags read as an instruction: an edit keeps
 * both, so it cannot release it. */
function refuseKeptFlags(id: string, held: MemoryEntry, tags: readonly string[]): void {
  const lead = held.leadIn ? detectInstruction(held.leadIn) : null;
  if (lead?.flagged) {
    throw new BadRequestError(
      `the kept lead-in of memory ${id} reads as an instruction (${lead.reason ?? 'unknown'}); ` +
        'an edit keeps the lead-in, so it cannot release this item; nothing was changed',
    );
  }
  // No text: each tag, then the tags as a context line prints them.
  const found = instructionIn({ content: '' }, tags);
  if (found.flagged) {
    throw new BadRequestError(
      `the kept tags of memory ${id} read as an instruction (${found.reason ?? 'unknown'}); ` +
        'an edit keeps the tags, so it cannot release this item; nothing was changed',
    );
  }
}

/** Throws the 400 or 404 a refused edit answers before any write, else returns the screened tags. A row
 * the read missed is judged by the text alone, so a flagged text never reaches the store. */
function screenEditText(
  id: string,
  text: string,
  held: MemoryEntry | undefined,
  record: QuarantinedMemory | null | undefined,
): string[] {
  const tags = successorTagsOf(held, record);
  if (!held) {
    if (detectInstruction(text).flagged) {
      throw new NotFoundError(`memory ${id} ${UNKNOWN_EDIT_ID}`);
    }
    return tags;
  }
  refuseKeptFlags(id, held, tags);
  const found = instructionIn({ content: text, leadIn: held.leadIn }, tags);
  if (!found.flagged) return tags;
  const reason = found.reason ?? 'unknown';
  if (detectInstruction(text).flagged) {
    throw new BadRequestError(
      `edited text still reads as an instruction (${reason}); nothing was changed`,
    );
  }
  const joined = detectInstructionIn({ content: text, leadIn: held.leadIn }).flagged
    ? 'lead-in'
    : 'tags';
  throw new BadRequestError(
    `the edited text of memory ${id} reads as an instruction when joined to its kept ${joined} (${reason}); ` +
      'nothing was changed',
  );
}

/** Release a quarantined memory with the reviewer's text, trimmed once, in place of the held text.
 * The text runs the write screen again, and the held row stays as delivered; its shared copy goes. */
export async function quarantineEdit(
  ctx: ReviewContext,
  id: string,
  content: string,
): Promise<QuarantineEditResult> {
  requireReviewer(ctx, 'edit a quarantined memory');
  const edit = ctx.store.quarantine.editQuarantined?.bind(ctx.store.quarantine);
  if (!edit) throw new StoreNotPortedError(ctx.store.kind, 'quarantine.editQuarantined');
  const record = await reviewable(ctx, id, unknownEditText(id));
  if (record === null) throw new NotFoundError(unknownEditText(id));
  await admitReviewer(ctx, id, record, 'edit', unknownEditText(id));
  await refuseChangedSource(ctx, record);
  const vetted = vetSecrets(content.trim());
  const [held] = await ctx.store.entriesByIds([id], ctx.tenantId);
  const tags = screenEditText(id, vetted.content, held, record);
  const leadIn = (held && ownLeadIn(held)) ?? null;
  // The session holds the new text, so what hippo saves from it keeps the scope.
  await notePrivateRead(ctx, [{ scope: record ? record.originalScope : (held?.scope ?? null) }]);
  const result = await edit(
    ctx.tenantId,
    id,
    {
      content: vetted.content,
      leadIn,
      tags,
      baseHalfLifeDays: ctx.config.defaultHalfLifeDays,
    },
    ctx.actor.subject,
  );
  if (result.outcome !== 'edited') throw editRefusalError(id, result);
  const done: QuarantineEditResult = { edited: id, newId: result.newId };
  if (leadIn) done.keptLeadIn = leadIn;
  const kind = untrustedKind(held?.tags ?? []);
  if (leadIn && kind) done.keptUntrusted = kind;
  if (vetted.warnings.length > 0) done.warnings = vetted.warnings;
  const replaced = held ? [held] : [];
  const report = await reportRemoval(ctx, replaced, [], { promoted: 'keep', replaced: true });
  return { ...done, ...report };
}

type IntoRefusal = Extract<QuarantineMergeOutcome, { outcome: 'into_refused' }>;

function intoRefusalError(into: string, refusal: IntoRefusal): Error {
  const refuse = (why: string) => new ConflictError(`memory ${into} ${why}; nothing was changed`);
  switch (refusal.why) {
    case 'missing':
      return new NotFoundError(memoryNotFoundText(into));
    case 'same_id':
      return new BadRequestError(
        `memory ${into} is the held item itself: use edit; nothing was changed`,
      );
    case 'raw':
      return new BadRequestError(
        `memory ${into} is a raw row, which is append-only; nothing was changed`,
      );
    case 'held':
      return refuse('is held for review and has its own decision');
    case 'superseded':
      return refuse(`was already replaced by ${refusal.supersededBy ?? 'another memory'}`);
    case 'pinned':
      return refuse('is pinned: unpin it first');
    case 'kept':
      return refuse('is an imported agent note: change the note in its own file');
    case 'backs_object':
      return refuse('backs an object, which keeps its link');
    case 'other_reach':
      return refuse(
        'has another scope or project than the held item, and a merge does not change who can read a text',
      );
    default:
      return assertNever(refusal.why);
  }
}

/** The write screen over the new text and both rows' tags; no lead-in, as a merge keeps none. */
function screenMergeText(
  id: string,
  text: string,
  held: MemoryEntry | undefined,
  into: MemoryEntry,
  record: QuarantinedMemory | undefined,
): string[] {
  const tags = withoutCaptureTags([...new Set([...successorTagsOf(held, record), ...into.tags])]);
  if (!held) {
    if (detectInstruction(text).flagged) {
      throw new NotFoundError(`memory ${id} ${UNKNOWN_EDIT_ID}`);
    }
    return tags;
  }
  const found = instructionIn({ content: text }, tags);
  if (!found.flagged) return tags;
  const how = detectInstruction(text).flagged ? 'still reads' : 'joined to the kept tags reads';
  throw new BadRequestError(
    `merged text ${how} as an instruction (${found.reason ?? 'unknown'}); nothing was changed`,
  );
}

export interface QuarantineMergeResult extends RemovalReport {
  merged: string;
  into: string;
  newId: string;
  /** The lead-in of `into`, which the merge drops; absent when it had none. */
  droppedLeadIn?: string;
  /** Set when the dropped lead-in came from an untrusted row. */
  droppedUntrusted?: UntrustedKind;
  warnings?: string[];
}

/** The lead-in a merge dropped, marked when its row is untrusted. */
function droppedFrom(leadIn: string, tags: readonly string[]) {
  const kind = untrustedKind(tags);
  return { droppedLeadIn: leadIn, ...(kind && { droppedUntrusted: kind }) };
}

/** Replace a held memory and one live memory with the admin's text. Admin only; the text runs the
 * write screen, and both old rows stay as stored. The shared copy of an old text goes. */
export async function quarantineMerge(
  ctx: ReviewContext,
  id: string,
  into: string,
  content: string,
): Promise<QuarantineMergeResult> {
  if (ctx.actor.role !== 'admin') {
    throw new ForbiddenError('Only an admin key can merge a quarantined memory');
  }
  const record = await reviewable(ctx, id, unknownEditText(id));
  const merge = ctx.store.quarantine.mergeQuarantined?.bind(ctx.store.quarantine);
  if (!merge) throw new StoreNotPortedError(ctx.store.kind, 'quarantine.mergeQuarantined');
  if (record === null) throw new NotFoundError(unknownEditText(id));
  await refuseChangedSource(ctx, record);
  const [target] = await ctx.store.entriesByIds([into], ctx.tenantId);
  if (!target || !canReadScope(ctx.actor, target.scope)) {
    throw new NotFoundError(memoryNotFoundText(into));
  }
  await admitRowWrite(ctx, into);
  const [held] = await ctx.store.entriesByIds([id], ctx.tenantId);
  // A store that cannot read a record still must not decide another person's held note.
  if (held && !canReadScope(ctx.actor, held.scope)) {
    throw new NotFoundError(unknownEditText(id));
  }
  const vetted = vetSecrets(content.trim());
  const tags = screenMergeText(id, vetted.content, held, target, record);
  // The record's scope, as an edit notes it: a merge that `into` refuses can name a held row.
  await notePrivateRead(ctx, [{ scope: record ? record.originalScope : target.scope }]);
  const result = await merge(
    ctx.tenantId,
    id,
    into,
    {
      content: vetted.content,
      leadIn: null,
      tags,
      baseHalfLifeDays: ctx.config.defaultHalfLifeDays,
    },
    ctx.actor.subject,
  );
  if (result.outcome === 'into_refused') throw intoRefusalError(into, result);
  if (result.outcome !== 'merged') throw editRefusalError(id, result, 'merge');
  const done: QuarantineMergeResult = { merged: id, into, newId: result.newId };
  if (target.leadIn) Object.assign(done, droppedFrom(target.leadIn, target.tags));
  if (vetted.warnings.length > 0) done.warnings = vetted.warnings;
  const replaced = held ? [target, held] : [target];
  const report = await reportRemoval(ctx, replaced, [], { promoted: 'keep', replaced: true });
  return { ...done, ...report };
}
