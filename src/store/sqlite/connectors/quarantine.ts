// hippo.db's Quarantine group: the review queue's rows, and the approve and reject writes with
// their audit rows.
import { deferDueMirrors } from '../folder-files/due-mirrors.js';
import { reviewKindOf } from '../../../base/records/review-kind.js';
import { MERGE_SOURCE_HALF_LIFE_FACTOR } from '../../../base/memory/merged-row.js';
import { appendAuditEvents } from '../audit/audit.js';
import { withWriteScopeOr, type DatabaseSyncLike } from '../../../db/index.js';
import type { KeysetPosition } from '../../../base/util/keyset.js';
import { keysetAfter } from '../../../db/sql.js';
import { readEntriesByIds, readEntry } from '../entries/entry-reads.js';
import { createSuccessor, type MemoryEntry } from '../../../base/memory/entry.js';
import { isQuarantineScope, isSuperseded } from '../../../base/memory/liveness.js';
import { isKeptForGood } from '../../../base/memory/keep-rules.js';
import { memoriesBackingAmong } from '../entries/delete-and-batch.js';
import { stampOriginProject } from '../entries/entry-row.js';
import type {
  QuarantineApproval,
  QuarantineListQuery,
  QuarantineRefusal,
  QuarantineRejection,
  QuarantinedMemory,
  Quarantine,
} from '../../../base/ports/store.js';
import {
  QUARANTINE_LIST_LIMIT,
  type QuarantineCalls,
  type QuarantineEditInput,
  type QuarantineEditOutcome,
  type QuarantineMergeOutcome,
  type QuarantineRow,
  type QuarantineStatus,
  type RejectedTextMark,
} from '../../../base/ports/store/quarantine.js';
import {
  ownScopeTouches,
  QUARANTINE_SCOPE_PREFIX,
  quarantineScopeFor,
} from '../../../base/scope/recall-scope.js';
import {
  normalizeValueForRejection,
  tombstoneDigest,
} from '../../../base/records/rejection-digest.js';
import { identityText } from '../../../base/util/same-text.js';
import { errorFields, errorMessage, log } from '../../../base/util/log.js';
import type { RemovedRows } from '../../../base/ports/store/entry-writes.js';
import type { Handles, StoreFiles } from '../runtime/open.js';
import { openStore } from '../runtime/handles.js';
import { bound } from '../runtime/bound.js';
import {
  auditingRefusal,
  cleanArchivedMirrors,
  supersedeInTx,
  writeEntryDbOnly,
  writeEntryMirrors,
} from '../entries/entry-writes.js';
import { archiveRawMemories } from '../entries/raw-archive.js';
import { insertRejectedValue, readRejectedValue, refuseRejectedText } from '../review/rejection.js';
import { markSummaryDirtyInTx } from '../entries/summary-dirty.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { markZeroBytes } from '../../../base/util/zero-byte.js';
import { handleNow, handleStamp } from '../runtime/handle-clock.js';
import { moveOneStatus } from '../runtime/status-transitions.js';
import { memoryIdOrNull, type MemoryId } from '../../../base/memory/memory-id.js';
import { storedMemoryId } from '../../rules/stored-memory-id.js';
import { ownLeadIn } from '../../../base/util/beside-line.js';
import { EVERYWHERE } from '../review/forgotten.js';
import { clearNeighbours } from '../review/neighbour-cleanup.js';

export { QUARANTINE_SCOPE_PREFIX };

// SAFETY: every read cast to this row selects SELECT_COLUMNS; scripts/checks/check-row-casts.mjs proves
// it.
interface QuarantineDbRow {
  tenant_id: string;
  memory_id: string;
  original_scope: string | null;
  reason: string;
  status: string;
  quarantined_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

const SELECT_COLUMNS =
  'tenant_id, memory_id, original_scope, reason, status, quarantined_at, decided_at, decided_by';

function fromDbRow(row: QuarantineDbRow): QuarantineRow {
  return {
    tenantId: row.tenant_id,
    memoryId: row.memory_id,
    originalScope: row.original_scope,
    reason: row.reason,
    // SAFETY: the quarantine INSERT and this module's UPDATE statements are the only writers of
    // status.
    status: row.status as QuarantineStatus,
    quarantinedAt: row.quarantined_at,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by,
  };
}

function readQuarantineRow(
  db: DatabaseSyncLike,
  tenantId: string,
  memoryId: MemoryId,
): QuarantineRow | null {
  const row = cachedStatement(
    db,
    `SELECT ${SELECT_COLUMNS} FROM memory_quarantine WHERE tenant_id = ? AND memory_id = ?`,
  ).get(tenantId, memoryId) as QuarantineDbRow | undefined;
  return row ? fromDbRow(row) : null;
}

interface ListQuarantineRowsOptions {
  readonly tenantId: string;
  readonly status?: QuarantineStatus | 'all';
  readonly limit?: number;
  readonly afterRow?: KeysetPosition;
}

function listQuarantineRows(
  db: DatabaseSyncLike,
  {
    tenantId,
    status = 'pending',
    limit = QUARANTINE_LIST_LIMIT,
    afterRow,
  }: ListQuarantineRowsOptions,
): QuarantineRow[] {
  // A pending row whose memory was deleted (e.g. Slack message_deleted) is dead; keep its history,
  // drop it from the queue.
  const live =
    status === 'pending'
      ? ' AND EXISTS (SELECT 1 FROM memories m WHERE m.id = memory_quarantine.memory_id AND m.tenant_id = ' +
        'memory_quarantine.tenant_id)'
      : '';
  const after = keysetAfter('quarantined_at', 'memory_id', afterRow);
  const order = 'ORDER BY quarantined_at DESC, memory_id DESC LIMIT ?';
  const rows =
    status === 'all'
      ? (cachedStatement(
          db,
          `SELECT ${SELECT_COLUMNS} FROM memory_quarantine WHERE tenant_id = ?${after.sql} ${order}`,
        ).all(tenantId, ...after.params, limit) as QuarantineDbRow[])
      : (cachedStatement(
          db,
          `SELECT ${SELECT_COLUMNS} FROM memory_quarantine WHERE tenant_id = ? AND status = ?${live}${after.sql} ` +
            `${order}`,
        ).all(tenantId, status, ...after.params, limit) as QuarantineDbRow[]);
  return rows.map(fromDbRow);
}

interface RecordQuarantineOptions {
  tenantId: string;
  memoryId: MemoryId;
  originalScope: string | null;
  reason: string;
  actor: string;
}

/** Insert the quarantine row + its audit event; caller runs this inside the memory's own write
 * transaction. */
export function recordQuarantine(db: DatabaseSyncLike, opts: RecordQuarantineOptions): void {
  // The row write marks the byte in the note's own scope, and the two must stay the same text.
  const originalScope = opts.originalScope && markZeroBytes(opts.originalScope);
  cachedStatement(
    db,
    `INSERT INTO memory_quarantine (tenant_id, memory_id, original_scope, reason, status, quarantined_at)
     VALUES (?, ?, ?, ?, 'pending', ?)`,
  ).run(opts.tenantId, opts.memoryId, originalScope, opts.reason, handleStamp(db));
  appendAuditEvents(db, [
    {
      tenantId: opts.tenantId,
      actor: opts.actor,
      op: 'quarantine',
      targetId: opts.memoryId,
      metadata: { reason: opts.reason, originalScope },
    },
  ]);
}

/** Who decides on which tenant's quarantined memory. */
interface DecisionOptions {
  readonly tenantId: string;
  readonly id: string;
  readonly actor: string;
}

function approveQuarantineRow(
  db: DatabaseSyncLike,
  { tenantId, id: memoryId, actor: decidedBy }: DecisionOptions,
): void {
  moveOneStatus(db, 'quarantineApprove', {
    id: memoryId,
    to: 'approved',
    tenantId,
    set: { decided_at: handleStamp(db), decided_by: decidedBy },
  });
}

function rejectQuarantineRow(
  db: DatabaseSyncLike,
  { tenantId, id: memoryId, actor: decidedBy }: DecisionOptions,
): void {
  moveOneStatus(db, 'quarantineReject', {
    id: memoryId,
    to: 'rejected',
    tenantId,
    set: { decided_at: handleStamp(db), decided_by: decidedBy },
  });
}

/** A page of the tenant's records, each with its memory's content read in the same query batch. */
function listQuarantined(
  db: DatabaseSyncLike,
  tenantId: string,
  { status, limit, after }: QuarantineListQuery,
): QuarantinedMemory[] {
  const rows = listQuarantineRows(db, { tenantId, status, limit, afterRow: after });
  const entries = readEntriesByIds(
    db,
    rows.map((row) => row.memoryId),
    tenantId,
  );
  return rows.map((row) => withText(row, entries.get(row.memoryId)));
}

/** A record with its memory's text, null once that row is gone. */
function withText(row: QuarantineRow, entry: MemoryEntry | null | undefined): QuarantinedMemory {
  const text = { ...row, content: entry?.content ?? null };
  const held: QuarantinedMemory = entry?.tags.length ? { ...text, tags: entry.tags } : text;
  return entry?.leadIn ? { ...held, leadIn: entry.leadIn } : held;
}

function readQuarantined(
  db: DatabaseSyncLike,
  tenantId: string,
  id: string,
): QuarantinedMemory | null {
  const memoryId = memoryIdOrNull(id);
  const row = memoryId === null ? null : readQuarantineRow(db, tenantId, memoryId);
  return row ? withText(row, readEntry(db, row.memoryId, tenantId)) : null;
}

/** The pending record, or why a decision on `id` is refused. */
function pendingOrRefusal(
  db: DatabaseSyncLike,
  tenantId: string,
  id: string,
): QuarantineRow | QuarantineRefusal {
  const memoryId = memoryIdOrNull(id);
  const row = memoryId === null ? null : readQuarantineRow(db, tenantId, memoryId);
  if (!row) return { outcome: 'not_quarantined' };
  if (row.status !== 'pending') return { outcome: 'already_decided', status: row.status };
  return row;
}

/** Accepting a merge is what fades its sources; the ids are for the mirrors. */
function fadeMergedSources(
  db: DatabaseSyncLike,
  { tenantId, reason }: QuarantineRow,
  held: MemoryEntry | null | undefined,
): string[] {
  if (!held || reviewKindOf(reason) !== 'merge') return [];
  // SAFETY: RETURNING names the one TEXT column the cast reads.
  const faded = cachedStatement(
    db,
    `UPDATE memories SET half_life_days = MAX(1, CAST(half_life_days * ${MERGE_SOURCE_HALF_LIFE_FACTOR} AS INTEGER))
      WHERE tenant_id = ? AND id IN (SELECT value FROM json_each(?)) AND superseded_by IS NULL AND pinned = 0
      RETURNING id`,
  ).all(tenantId, JSON.stringify(held.parents)) as Array<{ id: string }>;
  return faded.map((row) => row.id);
}

/** An approved edit of a GitHub item takes the place and the pin of the text that recall showed until now. */
function archiveReplacedText(
  db: DatabaseSyncLike,
  { tenantId, id, actor }: DecisionOptions,
): RemovedRows | undefined {
  // SAFETY: the SELECT names the two columns the cast reads.
  const older = cachedStatement(
    db,
    `SELECT o.id, o.pinned FROM memories n
       JOIN memories o ON o.artifact_ref = n.artifact_ref AND o.tenant_id = n.tenant_id AND o.scope = n.scope
      WHERE n.id = ? AND n.tenant_id = ? AND n.kind = 'raw' AND n.artifact_ref LIKE 'github://%'
        AND o.kind = 'raw' AND o.id <> n.id AND o.valid_from <= n.valid_from`,
  ).all(id, tenantId) as Array<{ id: string; pinned: number }>;
  if (older.length === 0) return undefined;
  const ids = older.map((row) =>
    storedMemoryId({ table: 'memories', id: row.id, column: 'id' }, row.id),
  );
  const whole = [...readEntriesByIds(db, ids, tenantId).values()];
  const alongside: MemoryEntry[] = [];
  archiveRawMemories(db, ids, {
    reason: `source_edited:approved:${id}`,
    who: actor,
    unasked: true,
    alongside,
  });
  if (older.some((row) => row.pinned)) {
    cachedStatement(db, `UPDATE memories SET pinned = 1 WHERE id = ? AND tenant_id = ?`).run(
      id,
      tenantId,
    );
  }
  return { whole, alongside };
}

type ApprovalDone = QuarantineApproval & {
  readonly faded?: readonly string[];
};

/** Puts the memory back under its original scope; the scope guard refuses a row moved since it
 * was quarantined. */
function approveQuarantined(
  db: DatabaseSyncLike,
  { tenantId, id, actor }: DecisionOptions,
): ApprovalDone {
  return withWriteScopeOr<ApprovalDone, ApprovalDone>(db, 'quarantine_approve', (rollback) => {
    const row = pendingOrRefusal(db, tenantId, id);
    if ('outcome' in row) return rollback(row);
    const quarantineScope = quarantineScopeFor(row.originalScope);
    // SAFETY: RETURNING names the one nullable TEXT column the cast reads.
    const updated = cachedStatement(
      db,
      `UPDATE memories SET scope = ?, last_retrieved = ? WHERE id = ? AND tenant_id = ? AND scope = ? ` +
        `RETURNING dag_parent_id`,
    ).get(row.originalScope, handleStamp(db), id, tenantId, quarantineScope) as
      | { dag_parent_id: string | null }
      | undefined;
    if (!updated) return rollback({ outcome: 'scope_moved' });
    // The hold marked the summary above, so putting the row back does too.
    if (updated.dag_parent_id) {
      markSummaryDirtyInTx(db, { summaryId: updated.dag_parent_id, tenantId, actor });
    }
    const released = readEntry(db, id, tenantId);
    if (released) refuseRejectedText(db, { ...released, tenantId, entryId: id });
    const faded = fadeMergedSources(db, row, released);
    const removed = archiveReplacedText(db, { tenantId, id, actor });
    approveQuarantineRow(db, { tenantId, id, actor });
    appendAuditEvents(db, [
      {
        tenantId,
        actor,
        op: 'quarantine_approve',
        targetId: id,
        metadata: { originalScope: row.originalScope },
      },
    ]);
    return { outcome: 'approved', faded, removed };
  });
}

/** The mark of `hippo reject` without its removal of other rows: one can be the person's own note. */
function markRejectedText(
  db: DatabaseSyncLike,
  record: QuarantineRow,
  { tenantId, id, actor, scoped }: DecisionOptions & { readonly scoped?: boolean },
): RejectedTextMark {
  if (scoped) return { unmarked: 'scoped' };
  const kind = reviewKindOf(record.reason);
  if (kind === 'merge' || kind === 'promotion') return { unmarked: kind };
  const held = readEntry(db, id, tenantId);
  if (!held) return { unmarked: 'gone' };
  if (!ownScopeTouches(null, held.scope)) return { unmarked: 'personal' };
  const digest = tombstoneDigest(held);
  if (!readRejectedValue(db, tenantId, digest)) {
    insertRejectedValue(db, {
      tenantId,
      digest,
      reason: 'rejected in the review queue',
      rejectedBy: actor,
      rejectedAt: handleStamp(db),
      sourceMemoryId: id,
      normalizedChars: normalizeValueForRejection(identityText(held)).length,
    });
  }
  clearNeighbours(db, tenantId, [held], [EVERYWHERE]);
  return { digest, tenantId, leadInOnly: Boolean(ownLeadIn(held)) };
}

/** Marks the record rejected and its text refused; the memory row is left as stored. */
function rejectQuarantined(
  db: DatabaseSyncLike,
  { tenantId, id, actor, scoped }: DecisionOptions & { readonly scoped?: boolean },
): QuarantineRejection {
  return withWriteScopeOr<QuarantineRejection, QuarantineRejection>(
    db,
    'quarantine_reject',
    (rollback) => {
      const row = pendingOrRefusal(db, tenantId, id);
      if ('outcome' in row) return rollback(row);
      rejectQuarantineRow(db, { tenantId, id, actor });
      const mark = markRejectedText(db, row, { tenantId, id, actor, scoped });
      const metadata = 'digest' in mark ? { digest: mark.digest } : {};
      appendAuditEvents(db, [{ tenantId, actor, op: 'quarantine_reject', targetId: id, metadata }]);
      return { outcome: 'rejected', mark };
    },
  );
}

/** What editQuarantined answers inside the store; the successor rides along so its mirror can be
 * written after the commit. */
type EditDone =
  | Exclude<QuarantineEditOutcome, { readonly outcome: 'edited' }>
  | {
      readonly outcome: 'edited';
      readonly newId: string;
      readonly successor: MemoryEntry;
      readonly faded: readonly string[];
    };

type HeldRefusal = Exclude<QuarantineEditOutcome, { readonly outcome: 'edited' }>;

/** The pending record and its held memory, or why neither an edit nor a merge may replace it. */
function replaceableHeld(
  db: DatabaseSyncLike,
  tenantId: string,
  id: string,
): { readonly row: QuarantineRow; readonly held: MemoryEntry } | HeldRefusal {
  const row = pendingOrRefusal(db, tenantId, id);
  if ('outcome' in row) return row;
  const held = readEntry(db, id, tenantId);
  if (!held) return { outcome: 'deleted' };
  if (held.scope !== quarantineScopeFor(row.originalScope)) return { outcome: 'scope_moved' };
  if (isSuperseded(held)) return { outcome: 'superseded', supersededBy: held.supersededBy };
  return { row, held };
}

/** An edited merge is a person's text, which a removal no person asked for must know and leave. */
const editedConfidence = (held: MemoryEntry): MemoryEntry['confidence'] =>
  held.source === 'consolidation' ? 'verified' : held.confidence;

/** The admin's text as the held row's successor under its original scope; the held row stays as
 * delivered. */
function editQuarantined(
  db: DatabaseSyncLike,
  files: StoreFiles,
  { tenantId, id, actor }: DecisionOptions,
  edit: QuarantineEditInput,
): EditDone {
  return withWriteScopeOr<EditDone, EditDone>(db, 'quarantine_edit', (rollback) => {
    const found = replaceableHeld(db, tenantId, id);
    if ('outcome' in found) return rollback(found);
    const { row, held } = found;
    const options = { tenantId, baseHalfLifeDays: edit.baseHalfLifeDays, tags: [...edit.tags] };
    const successor = stampOriginProject(files, {
      ...createSuccessor(held, edit.content, options, handleNow(db)),
      scope: row.originalScope,
      // A plain approve keeps the held row's tier, so an edit does too.
      confidence: editedConfidence(held),
      artifactRef: held.artifactRef,
      parents: [id],
      leadIn: edit.leadIn,
    });
    const claim = { tenantId, newId: successor.id, says: successor.content, actor };
    if (!supersedeInTx(db, { ...claim, id })) {
      return rollback({ outcome: 'scope_moved' });
    }
    writeEntryDbOnly(db, successor, { actor });
    const faded = fadeMergedSources(db, row, held);
    approveQuarantineRow(db, { tenantId, id, actor });
    appendAuditEvents(db, [
      {
        tenantId,
        actor,
        op: 'quarantine_edit',
        targetId: id,
        metadata: { originalScope: row.originalScope, newId: successor.id },
      },
    ]);
    return { outcome: 'edited', newId: successor.id, successor, faded };
  });
}

type IntoRefusal = Extract<QuarantineMergeOutcome, { readonly outcome: 'into_refused' }>;

const intoRefused = (why: IntoRefusal['why']): IntoRefusal => ({ outcome: 'into_refused', why });

interface MergeOptions extends DecisionOptions {
  readonly into: string;
}

/** The live row a merge replaces with the held one, or why it may not. */
function mergeTarget(
  db: DatabaseSyncLike,
  { tenantId, id, into }: MergeOptions,
  originalScope: string | null,
  held: MemoryEntry,
): MemoryEntry | IntoRefusal {
  if (into === id) return intoRefused('same_id');
  const target = readEntry(db, into, tenantId);
  if (!target) return intoRefused('missing');
  if (isQuarantineScope(target.scope)) return intoRefused('held');
  if (isSuperseded(target)) {
    return { ...intoRefused('superseded'), supersededBy: target.supersededBy };
  }
  if (target.kind === 'raw') return intoRefused('raw');
  if (target.pinned) return intoRefused('pinned');
  if (isKeptForGood(target)) return intoRefused('kept');
  if (memoriesBackingAmong(db, [into]).has(into)) return intoRefused('backs_object');
  // The successor takes the record's scope and the held row's project, so `into` must share both.
  if (target.scope !== originalScope || target.originProject !== held.originProject) {
    return intoRefused('other_reach');
  }
  return target;
}

type MergeDone =
  | Exclude<QuarantineMergeOutcome, { readonly outcome: 'merged' }>
  | {
      readonly outcome: 'merged';
      readonly newId: string;
      readonly successor: MemoryEntry;
      readonly faded: readonly string[];
    };

/** One successor in place of the held row and a live one; both stay as stored. */
function mergeQuarantined(
  db: DatabaseSyncLike,
  files: StoreFiles,
  options: MergeOptions,
  edit: QuarantineEditInput,
): MergeDone {
  const { tenantId, id, into, actor } = options;
  return withWriteScopeOr<MergeDone, MergeDone>(db, 'quarantine_merge', (rollback) => {
    const found = replaceableHeld(db, tenantId, id);
    if ('outcome' in found) return rollback(found);
    const { row, held } = found;
    const target = mergeTarget(db, options, row.originalScope, held);
    if ('outcome' in target) return rollback(target);
    const successorOptions = {
      tenantId,
      baseHalfLifeDays: edit.baseHalfLifeDays,
      tags: [...edit.tags],
    };
    const successor = stampOriginProject(files, {
      ...createSuccessor(held, edit.content, successorOptions, handleNow(db)),
      scope: row.originalScope,
      confidence: editedConfidence(held),
      artifactRef: held.artifactRef ?? target.artifactRef,
      owner: held.owner === target.owner ? held.owner : null,
      // Not `into`: sleep cuts a superseded parent's text out of a merged row.
      parents: [id],
      leadIn: edit.leadIn,
    });
    const claim = { tenantId, newId: successor.id, says: successor.content, actor };
    if (!supersedeInTx(db, { ...claim, id })) {
      return rollback({ outcome: 'scope_moved' });
    }
    if (!supersedeInTx(db, { ...claim, id: into })) {
      return rollback(intoRefused('superseded'));
    }
    writeEntryDbOnly(db, successor, { actor });
    const faded = fadeMergedSources(db, row, held);
    approveQuarantineRow(db, { tenantId, id, actor });
    appendAuditEvents(db, [
      {
        tenantId,
        actor,
        op: 'quarantine_merge',
        targetId: id,
        metadata: { originalScope: row.originalScope, newId: successor.id, into },
      },
    ]);
    return { outcome: 'merged', newId: successor.id, successor, faded };
  });
}

/** After the commit, best effort: a failed rewrite leaves the markdown mirror showing the
 * quarantine scope, which still hides the memory. */
function rewriteMirror(
  db: DatabaseSyncLike,
  files: StoreFiles,
  tenantId: string,
  id: string,
): void {
  try {
    const restored = readEntry(db, id, tenantId);
    if (restored) writeEntryMirrors(files.hippoRoot, restored);
  } catch (err) {
    log.error(
      `quarantine: mirror rewrite failed for ${id}: ${errorMessage(err)}`,
      errorFields(err),
    );
  }
}

interface Decision extends DecisionOptions {
  readonly decision: 'approve' | 'reject';
}

function decide(
  db: DatabaseSyncLike,
  files: StoreFiles,
  { tenantId, id, decision, actor, scoped }: Decision & { readonly scoped?: boolean },
) {
  if (decision === 'reject') {
    const rejected = rejectQuarantined(db, { tenantId, id, actor, scoped });
    // The mirrors of the rows that lost the rejected text beside them.
    deferDueMirrors(files);
    return rejected;
  }
  const result = auditingRefusal(db, actor, () => approveQuarantined(db, { tenantId, id, actor }));
  if (result.outcome !== 'approved') return result;
  for (const changed of [id, ...(result.faded ?? [])]) rewriteMirror(db, files, tenantId, changed);
  const { outcome, removed } = result;
  for (const { id: gone } of removed?.whole ?? []) {
    cleanArchivedMirrors(
      db,
      files,
      storedMemoryId({ table: 'memories', id: gone, column: 'id' }, gone),
    );
  }
  return { outcome, ...(removed && { removed }) };
}

/** A tombstone refusal leaves its reject_refusal row after the rollback; the mirrors follow the
 * commit. */
function editThenMirror(
  db: DatabaseSyncLike,
  files: StoreFiles,
  options: DecisionOptions,
  input: QuarantineEditInput,
): QuarantineEditOutcome {
  const result = auditingRefusal(db, options.actor, () =>
    editQuarantined(db, files, options, input),
  );
  if (result.outcome !== 'edited') return result;
  writeEntryMirrors(files.hippoRoot, result.successor);
  for (const id of [options.id, ...result.faded]) rewriteMirror(db, files, options.tenantId, id);
  deferDueMirrors(files);
  return { outcome: 'edited', newId: result.newId };
}

function mergeThenMirror(
  db: DatabaseSyncLike,
  files: StoreFiles,
  options: MergeOptions,
  input: QuarantineEditInput,
): QuarantineMergeOutcome {
  const result = auditingRefusal(db, options.actor, () =>
    mergeQuarantined(db, files, options, input),
  );
  if (result.outcome !== 'merged') return result;
  writeEntryMirrors(files.hippoRoot, result.successor);
  for (const id of [options.id, options.into, ...result.faded]) {
    rewriteMirror(db, files, options.tenantId, id);
  }
  deferDueMirrors(files);
  return { outcome: 'merged', newId: result.newId };
}

export function sqliteQuarantine({ on, files }: Handles): Quarantine {
  const quarantine: QuarantineCalls = {
    ...bound<Pick<QuarantineCalls, 'listQuarantined' | 'readQuarantined'>>(on, {
      listQuarantined: listQuarantined,
      readQuarantined: readQuarantined,
    }),
    // An approval, edit or merge rewrites a mirror, so each opens the store with its mirror folders.
    ...bound<Pick<QuarantineCalls, 'decideQuarantined' | 'editQuarantined' | 'mergeQuarantined'>>(
      on,
      {
        decideQuarantined: (db, ...[tenantId, id, decision, actor, scoped]) =>
          decide(db, files, { tenantId, id, decision, actor, scoped }),
        editQuarantined: (db, tenantId, id, input, actor) =>
          editThenMirror(db, files, { tenantId, id, actor }, input),
        mergeQuarantined: (db, ...[tenantId, id, into, input, actor]) =>
          mergeThenMirror(db, files, { tenantId, id, into, actor }, input),
      },
      openStore,
    ),
  };
  // SAFETY: decide answers each decision with the outcome the port's overload for it names.
  return quarantine as Quarantine;
}
