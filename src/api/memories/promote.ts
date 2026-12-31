// Promote to the global store, supersede with a successor, and archive raw memories.

import {
  BadRequestError,
  ConflictError,
  memoryNotFoundText,
} from '../../base/errors/api-errors.js';
import type { StoreHome } from '../../base/ports/store.js';
import { StoreNotPortedError } from '../../base/util/store-blocked.js';
import { assertCallerProject, classifyOriginProject } from '../../base/scope/project-identity.js';
import {
  createSuccessor,
  generateId,
  withoutCaptureTags,
  type Layer,
  type MemoryEntry,
} from '../../base/memory/entry.js';
import { detectSecret } from '../../base/util/secret-detect.js';
import { searchTags } from '../../base/util/trust-tags.js';
import { embedMemoryDetached, folderEmbedTarget } from '../../domain/search/embed-memories.js';
import { heldCopyId, sharedOrigin } from '../../domain/sharing/share.js';
import { globalTargetOf } from '../infra.js';
import { indexWritten, withDetached } from '../detached.js';
import { admitOriginWrite, admitRowWrite } from '../project-write-gate.js';
import { notePrivateRead } from '../private-reads.js';
import { sharedStoreOf, type Context, type ContextWith } from '../types.js';
import {
  assertCopyRight,
  assertWriteRight,
  canReadScope,
  isPersonalScope,
  isQuarantineScope,
  isRestrictedScope,
  ScopeForbiddenError,
  scopeReaderOf,
} from '../../base/scope/recall-scope.js';
import { isSuperseded } from '../../base/memory/liveness.js';
import { forgetSummariesAbove, removeRow } from '../../domain/trust/reject-flow.js';
import { removeChatCopies } from './forget-copies.js';
import { reportRemoval, type RemovalReport } from './removal.js';
import {
  assertNoSourceMarks,
  markedTags,
  reviewerOf,
  screenWrite,
  type ReviewGroup,
} from './write-screen.js';

/** `globalId` names the copy in the global store; on a shared store nothing is copied and it
 * equals `sourceId`. */
export interface PromoteResult {
  ok: true;
  sourceId: string;
  globalId: string;
  /** Set on a shared store only: the row's origin project, null when it has none. */
  originProject?: string | null;
  /** Set when `to` was given: `globalId` names a copy that waits for an admin. */
  held?: true;
}

/** The caller's project, which a shared store needs to tell whose row it is. */
export interface PromoteOptions {
  readonly project?: { readonly name: string; readonly aliases?: readonly string[] };
  /** `company` or a restricted scope: on a shared store, hold a copy for an admin. */
  readonly to?: string;
}

/** Copies a local memory into the global store, unless a live row of its project there holds
 * its text; the inner writeEntry emits 'remember' there, and we add a 'promote' audit event so
 * intent stays distinct. The copy keeps the entry's tenantId on the global side. A shared store
 * copies nothing: see promoteInPlace. */
export async function promote(
  ctx: ContextWith<never, 'folderFiles' | ReviewGroup>,
  id: string,
  opts: PromoteOptions = {},
): Promise<PromoteResult> {
  if (sharedStoreOf(ctx)) return promoteInPlace(ctx, id, opts);
  if (opts.to !== undefined) throw new BadRequestError('`to` needs a team server');
  const files = ctx.store.folderFiles;
  if (files === undefined) throw new StoreNotPortedError(ctx.store.kind, 'folderFiles');
  // Another tenant's row and a row out of the caller's reach read alike, so the reply says nothing
  // of either.
  const [entry] = await ctx.store.entriesByIds([id], ctx.tenantId);
  assertCopyRight(scopeReaderOf(ctx.actor), entry, id, memoryNotFoundText(id));
  // A root's reach sets it for a store kept in a folder, so only a context built without a reach
  // lacks it.
  const target = globalTargetOf(ctx);
  if (target === undefined) {
    throw new Error('promote needs ctx.reach.globalTarget, the global store to copy into');
  }
  assertPromotable(id, entry);

  const globalEntry = globalCopyOf(await files.home(), entry);
  // Sleep, a share or an earlier promote may have copied it; another project's copy does not count.
  const heldId = await heldCopyId(target.store.captures, entry, ctx.tenantId, {
    scope: entry.scope,
    origin: globalEntry.originProject ?? null,
    syncedFrom: entry.id,
  });
  const [held] = heldId ? await target.store.entriesByIds([heldId], ctx.tenantId) : [];
  const copy = held ? promotedAgain(held, globalEntry) : globalEntry;
  if (copy === held) return { ok: true, sourceId: id, globalId: copy.id };

  // The 'promote' row commits with the global copy, so no write follows the commit and a busy store
  // fails the whole promote.
  await target.store.promotion.writeCopy(copy, {
    actor: ctx.actor.subject,
    sourceId: id,
    auditAs: { tenantId: ctx.tenantId, actor: ctx.actor.subject },
  });
  // A promote may create the global store, which only the write target names before it exists.
  await withDetached(ctx, (detached) =>
    embedMemoryDetached(folderEmbedTarget(target, ctx.infra), copy, detached),
  );
  return { ok: true, sourceId: id, globalId: copy.id };
}

/** The copy of a local memory, with a new `g_` id so it cannot collide. A project store's NULL
 * row gets its folder back. */
function globalCopyOf(local: StoreHome, entry: MemoryEntry): MemoryEntry {
  return {
    ...entry,
    id: generateId('g'),
    source: `promoted:${local.folder}`,
    originProject: sharedOrigin(local, entry),
  };
}

/** The `held` copy with the pin and the tags of the note promoted now, or `held` itself when it has them. */
function promotedAgain(held: MemoryEntry, fresh: MemoryEntry): MemoryEntry {
  // A forget takes a shared copy and leaves a promoted one, so the copy sleep made changes its label.
  const source = held.source.startsWith('shared:') ? fresh.source : held.source;
  const pinned = held.pinned || fresh.pinned;
  // Capture's own tags would keep a copy that a person typed out of ambient context.
  const tags = [...new Set([...held.tags, ...withoutCaptureTags([...searchTags(fresh.tags)])])];
  const same = source === held.source && pinned === held.pinned && tags.length === held.tags.length;
  return same ? held : { ...held, source, pinned, tags };
}

async function promoteInPlace(
  ctx: ContextWith<never, ReviewGroup>,
  id: string,
  { project, to }: PromoteOptions,
): Promise<PromoteResult> {
  if (!ctx.actor.hostAdmin) {
    if (project === undefined) {
      throw new BadRequestError("a shared store needs the caller's project");
    }
    assertCallerProject(project);
  }
  let row = await promotableRow(ctx, id, project);
  if (ctx.projectWriteGate !== undefined) {
    await admitOriginWrite(ctx, row.originProject);
    const now = await promotableRow(ctx, id, project);
    if ((now.originProject ?? null) !== (row.originProject ?? null)) {
      throw new ConflictError(
        `Refusing to promote ${id}: its project changed while the project write gate was asked; retry`,
      );
    }
    row = now;
  }
  // Loaded only with `to`, so no other command's start loads it.
  const heldId =
    to === undefined
      ? undefined
      : await (await import('./hold-promotion.js')).holdPromotion(ctx, row, to);
  await ctx.store.appendAuditEvents([
    {
      tenantId: ctx.tenantId,
      actor: ctx.actor.subject,
      op: 'promote',
      targetId: id,
      metadata: heldId === undefined ? { sourceId: id } : { sourceId: id, to, heldId },
    },
  ]);
  if (heldId !== undefined) return { ok: true, sourceId: id, globalId: heldId, held: true };
  return { ok: true, sourceId: id, globalId: id, originProject: row.originProject ?? null };
}

async function promotableRow(
  ctx: Context,
  id: string,
  project: PromoteOptions['project'],
): Promise<MemoryEntry> {
  const [entry] = await ctx.store.entriesByIds([id], ctx.tenantId);
  const ref =
    project === undefined
      ? undefined
      : { name: project.name, legacyName: project.name, aliases: [...(project.aliases ?? [])] };
  const admitted =
    ctx.actor.hostAdmin === true ||
    (entry !== undefined &&
      ref !== undefined &&
      classifyOriginProject(entry.originProject, ref) !== 'cross-project');
  const row = admitted ? entry : undefined;
  assertCopyRight(scopeReaderOf(ctx.actor), row, id, memoryNotFoundText(id));
  assertPromotable(id, row);
  return row;
}

function assertPromotable(id: string, entry: MemoryEntry): void {
  // The copy of a superseded row is born superseded and recall drops it.
  if (isSuperseded(entry)) {
    const by = entry.supersededBy;
    throw new ConflictError(
      by === ''
        ? `Refusing to promote ${id}: it is already superseded.`
        : `Refusing to promote ${id}: it is superseded by ${by}; promote that one instead.`,
    );
  }
  // Same quarantine veto as shareMemory; a promoted copy would have no quarantine record to review.
  if (isQuarantineScope(entry.scope)) {
    throw new BadRequestError(
      `Refusing to promote ${id}: it is quarantined pending review. Approve it first via 'hippo quarantine approve ` +
        `${id}'.`,
    );
  }
  if (isPersonalScope(entry.scope ?? null)) {
    throw new BadRequestError(
      `Refusing to promote ${id}: it is a personal memory and stays with its owner on this server.`,
    );
  }

  // Secret producer veto: promote is a producer path to the global store exactly like shareMemory -
  // same hard rule.
  const promoteSecret = detectSecret(entry);
  if (promoteSecret.flagged) {
    throw new BadRequestError(
      `Refusing to promote ${id} to the global store: content matches secret material (${promoteSecret.reason}). ` +
        `Secrets stay in their owning project's store.`,
    );
  }
}

/** Replace an old memory with new content, chaining old.supersededBy = new.id; the store commits
 * both rows and the audit row together. The shared copy of the old text goes, a promoted one stays. */
export interface SupersedeResult extends RemovalReport {
  ok: true;
  oldId: string;
  newId: string;
  /** Set when the successor was held for review: the old row is superseded, and the new one waits in the queue. */
  quarantined?: { reason: string };
}
/** What the successor takes instead of the old row's value. Never set from a request body: the
 * CLI fills it from its flags. */
export interface SupersedeOverrides {
  layer?: Layer;
  tags?: string[];
  pinned?: boolean;
}
export async function supersede(
  ctx: Context,
  oldId: string,
  newContent: string,
  overrides: SupersedeOverrides = {},
): Promise<SupersedeResult> {
  assertNoSourceMarks(ctx, { tags: overrides.tags });
  const admitted = await admitRowWrite(ctx, oldId, `Memory not found: ${oldId}`);
  const old = admitted?.row ?? (await ctx.store.entriesByIds([oldId], ctx.tenantId))[0];
  const target = await assertSupersedable(ctx, oldId, old ?? null);
  const home = admitted?.home ?? null;
  let source = target;
  // An open row's new text takes the gate's scope, as in remember; the old row keeps its own.
  if (home !== null && !isRestrictedScope(target.scope)) {
    if (!canReadScope(ctx.actor, home)) throw new ScopeForbiddenError(home);
    source = { ...target, scope: home };
  }
  const done = await supersedeScreened(ctx, source, newContent, overrides);
  // Held or not, the new text replaces the old one, which must not stay live in another store.
  const report = await reportRemoval(ctx, [target], [], { promoted: 'keep', replaced: true });
  return { ...done, ...report };
}

/** The successor runs the same screen as remember: a member's flagged text in a shared scope is held where the
 * store reviews and holds a supersede (`supersedeHeld`), else tagged. Secret vetting is not done here. */
async function supersedeScreened(
  ctx: ContextWith<never, ReviewGroup>,
  target: MemoryEntry,
  newContent: string,
  overrides: SupersedeOverrides,
): Promise<SupersedeResult> {
  const reviewer = reviewerOf(ctx);
  // The new words are the caller's own, not the file's.
  const tags = withoutCaptureTags(overrides.tags ?? [...searchTags(target.tags)]);
  const verdict = screenWrite(ctx.actor, {
    // The successor keeps the old row's lead-in, and recall shows it above the new content.
    text: { content: newContent, leadIn: target.leadIn },
    tags,
    scope: target.scope ?? null,
    untrusted: false,
    holds: reviewer?.supersedeHeld !== undefined,
  });
  const next = createSuccessor(
    target,
    newContent,
    {
      tenantId: ctx.tenantId,
      baseHalfLifeDays: ctx.config.defaultHalfLifeDays,
      layer: overrides.layer,
      tags: markedTags(tags, verdict.marks),
      pinned: overrides.pinned,
    },
    ctx.infra.clock(),
  );
  const successor = { ...next, scope: verdict.scope };
  // The session holds the new text, so what hippo saves from it keeps the scope.
  await notePrivateRead(ctx, [{ scope: target.scope, id: successor.id }]);
  const write = {
    tenantId: ctx.tenantId,
    actor: ctx.actor.subject,
    ...scopeReaderOf(ctx.actor),
    oldId: target.id,
    successor,
    byPerson: true,
  } as const;
  const done = { ok: true, oldId: target.id, newId: successor.id } as const;
  if (reviewer?.supersedeHeld && verdict.quarantine) {
    await reviewer.supersedeHeld({ ...write, quarantine: verdict.quarantine });
    return { ...done, quarantined: { reason: verdict.quarantine.reason } };
  }
  await ctx.store.entryWrites.supersede(write);
  await indexWritten(ctx, successor);
  return done;
}

/** The tenant-scoped row to supersede; another tenant's id, or a row out of reach, reads as not
 * found. */
async function assertSupersedable(
  ctx: Context,
  oldId: string,
  old: MemoryEntry | null,
): Promise<MemoryEntry> {
  const row = old ?? undefined;
  assertWriteRight(scopeReaderOf(ctx.actor), row, oldId, `Memory not found: ${oldId}`);
  // The CAS UPDATE closes the race; this check only gives a clearer error in the common
  // single-writer case.
  if (isSuperseded(row)) {
    const by = row.supersededBy;
    // A forgotten successor cannot be superseded in its place, so the old row takes a new one.
    if (by && (await ctx.store.entriesByIds([by], row.tenantId)).length === 0) return row;
    throw new ConflictError(
      by === ''
        ? `Memory ${oldId} is already superseded.`
        : `Memory ${oldId} is already superseded by ${by}. Supersede that one instead.`,
    );
  }
  return row;
}

export interface ArchiveRawResult extends RemovalReport {
  ok: true;
  archivedAt: string;
  /** Ids of the facts and merged memories of a person that an `unasked` archive left. */
  keptRows?: readonly string[];
}

function archiveOf(ctx: Context, id: string, reason: string) {
  return {
    tenantId: ctx.tenantId,
    actor: ctx.actor.subject,
    ...scopeReaderOf(ctx.actor),
    id,
    reason,
  };
}

/** Archive a kind='raw' memory: its metadata moves to raw_archive and the row is deleted, with the
 * merged memories, facts and shared copies made from it, but not a promoted copy. The store writes
 * the one archive_raw audit row, under the caller's subject. An importer that follows its source
 * file sets `unasked`: no person asked, so shared copies and what one pinned or reworded stay. */
export async function rawArchive(
  ctx: Context,
  id: string,
  reason: string,
  { unasked = false }: { readonly unasked?: boolean } = {},
): Promise<ArchiveRawResult> {
  const started = ctx.infra.clock().getTime();
  await admitRowWrite(ctx, id);
  const [row] = await ctx.store.entriesByIds([id], ctx.tenantId);
  const asked = unasked ? { unasked } : { named: true as const };
  const removal = { ...archiveOf(ctx, id, reason), ...asked };
  const done = await removeRow(ctx.store, removal, row?.dagParentId);
  const { archivedAt, alongside, marked, keptRows = [] } = done;
  if (archivedAt === undefined) throw new Error(`the store gave no archive time for ${id}`);
  if (unasked) return { ok: true, archivedAt, keptRows: keptRows.map((kept) => kept.id) };
  const report = await reportRemoval(ctx, row ? [row] : [], alongside, {
    promoted: 'keep',
    marked: marked && row,
    chat: await removeChatCopies(ctx, row, started),
  });
  return { ok: true, archivedAt, ...report };
}

export interface UndoReplacementResult extends RemovalReport {
  kind: 'replacement' | 'merge' | 'close';
  /** The memory that is shown again, or the merge's sources that are still here. */
  oldIds: readonly string[];
  /** The newer memory: it went, except for a 'close', which leaves it. */
  newId: string;
}

/** Takes back one explicit replacement by either id, a sleep merge by the merged id, or a small
 * model's close by the old id. */
export async function undoReplacement(
  ctx: ContextWith<'folderFiles'>,
  id: string,
): Promise<UndoReplacementResult> {
  const started = ctx.infra.clock().getTime();
  await admitRowWrite(ctx, id);
  const by = { tenantId: ctx.tenantId, actor: ctx.actor.subject, ...scopeReaderOf(ctx.actor) };
  const done = await ctx.store.entryWrites.undoReplacement?.({ ...by, id });
  if (done === undefined) {
    throw new BadRequestError('This store cannot take a replacement back. Nothing was changed.');
  }
  const { kind, oldIds, newId, removed, restored, alongside } = done;
  const gone = removed ? [removed] : [];
  const parents = [...gone, ...alongside].map((row) => row.dagParentId);
  await forgetSummariesAbove(ctx.store, by, parents);
  // The words of a merge are those of its sources, which stay.
  const wrong = restored && removed ? removed : undefined;
  const chat = await removeChatCopies(ctx, wrong, started, restored);
  const report = await reportRemoval(ctx, gone, alongside, { promoted: 'keep', chat });
  return { kind, oldIds, newId, ...report };
}
