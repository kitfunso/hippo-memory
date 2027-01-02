// hippo.db's Rejections group: reject, unreject and list rejected values, each on one handle of its
// own. A file apart from rejection.ts: sqlite/runtime/open.ts imports that one, so an open there would be
// an import cycle.
import { withWriteScope, type DatabaseSyncLike } from '../../../db/index.js';
import { DAG_LEVEL, type MemoryEntry } from '../../../base/memory/entry.js';
import { parseMemoryId } from '../../../base/memory/memory-id.js';
import { heldTexts, identityText } from '../../../base/util/same-text.js';
import { audit } from '../audit/audit-event.js';
import { deleteEntryCore } from '../entries/delete-and-batch.js';
import {
  deleteDormantRow,
  dormantSnapshotsByIds,
  dormantTextsByIds,
  dormantTextsPage,
} from '../dormant/dormant-rows.js';
import { entryRejectRow, readEntriesByIds, listTenantTextsPage } from '../entries/entry-reads.js';
import { replaceFtsRows } from '../entries/entry-row.js';
import { removeDerivedRows, type RowRemoval } from '../entries/merge-sources.js';
import { unlinkDormantChildrenInTx } from '../entries/summary-dirty.js';
import { deferDueMirrors } from '../folder-files/due-mirrors.js';
import { purgeMirrorBestEffort } from '../folder-files/mirrors.js';
import type { Handles, StoreFiles } from '../runtime/open.js';
import { archiveRawMemories, markMirrorCleaned } from '../entries/raw-archive.js';
import {
  deleteRejectedValue,
  insertRejectedValue,
  listRejectedValues,
  checkRejectionGuard,
} from './rejection.js';
import {
  normalizeValueForRejection,
  rowDigests,
  tombstoneDigest,
} from '../../../base/records/rejection-digest.js';
import type {
  AppliedRejection,
  LiftedRejection,
  Rejection,
  RejectionCheck,
  Rejections,
} from '../../../base/ports/store/rejections.js';
import { rejectedText, rejectionReaches } from '../../../base/records/rejection-text.js';
import { RejectedValueError } from '../../../base/errors/api-errors.js';
import { openStore } from '../runtime/handles.js';
import { bound } from '../runtime/bound.js';
import type { EntryCursor } from '../../../base/ports/store/types.js';
import { READ_PAGE_ROWS } from '../../../base/util/pages.js';
import { handleStamp } from '../runtime/handle-clock.js';
import { parseJsonArray } from '../runtime/rows.js';
import { EVERYWHERE, forgottenAmong, liftMarks, markForgotten } from './forgotten.js';
import { ownLeadIn } from '../../../base/util/beside-line.js';

/** Whether a row's text and lead-in hold the rejected value; a merged row's source texts have none. */
type HoldsValue = (text: string, leadIn?: string | null) => boolean;

/** What one rejection removed and wrote, gathered across the live and dormant passes. */
export type Removal = Omit<AppliedRejection, 'digest' | 'content' | 'leadInOnly'>;

/** The rows that hold the text whole, by table, and the merged rows that hold it as one text. */
interface Holders {
  readonly live: readonly MemoryEntry[];
  readonly dormantIds: readonly string[];
  readonly mergedIds: readonly string[];
}

/** How a row holds the rejected text: as its whole text, as one text of a sleep-merged row, or
 * not at all. */
function holdOf(
  row: { content: string; leadIn?: string | null; source: string | null },
  holdsValue: HoldsValue,
): 'whole' | 'merged' | null {
  if (holdsValue(row.content, row.leadIn)) return 'whole';
  return heldTexts({ content: row.content, source: row.source ?? '' }).some((t) => holdsValue(t))
    ? 'merged'
    : null;
}

/** The ids of the tenant's rows in reach that hold the text, live then dormant, read a page at a
 * time with no lock held: the rejected-value row is already committed, so no write can add a
 * holder behind the walk. */
function listHolderIds(
  db: DatabaseSyncLike,
  rejection: Rejection,
  holdsValue: HoldsValue,
): string[] {
  const { tenantId } = rejection;
  const found: string[] = [];
  const keep = (row: {
    id: string;
    content: string;
    lead_in: string | null;
    source: string | null;
    scope: string | null;
  }): void => {
    const text = { content: row.content, leadIn: row.lead_in, source: row.source };
    if (rejectionReaches(rejection.ownScope, row.scope) && holdOf(text, holdsValue) !== null) {
      found.push(row.id);
    }
  };
  let after: EntryCursor | null = null;
  do {
    const page = listTenantTextsPage(db, tenantId, {
      limit: READ_PAGE_ROWS,
      after: after ?? undefined,
    });
    page.texts.forEach(keep);
    after = page.next;
  } while (after !== null);
  for (let afterId = ''; ;) {
    const page = dormantTextsPage(db, tenantId, { limit: READ_PAGE_ROWS, afterId });
    page.forEach(keep);
    if (page.length < READ_PAGE_ROWS) return found;
    afterId = page[page.length - 1].id;
  }
}

/** The found rows read again under the write lock, each still in reach and still holding the
 * text; a row that sleep moved between the walk and the lock is read from the table it now sits
 * in. */
function heldUnderLock(
  db: DatabaseSyncLike,
  rejection: Rejection,
  holdsValue: HoldsValue,
  ids: string[],
): Holders {
  const { tenantId, ownScope } = rejection;
  const inReach = (scope: string | null | undefined): boolean => rejectionReaches(ownScope, scope);
  const live = readEntriesByIds(db, ids, tenantId);
  const dormant = dormantTextsByIds(
    db,
    tenantId,
    ids.filter((id) => !live.has(id)),
  );
  const liveHolding = (hold: 'whole' | 'merged'): MemoryEntry[] =>
    ids.flatMap((id) => {
      const row = live.get(id);
      return row && inReach(row.scope) && holdOf(row, holdsValue) === hold ? [row] : [];
    });
  const dormantHolding = (hold: 'whole' | 'merged'): string[] =>
    ids.filter((id) => {
      const row = dormant.get(id);
      if (row === undefined || !inReach(row.scope)) return false;
      const text = { content: row.content, leadIn: row.lead_in, source: row.source };
      return holdOf(text, holdsValue) === hold;
    });
  return {
    live: liveHolding('whole'),
    dormantIds: dormantHolding('whole'),
    mergedIds: [...liveHolding('merged').map((row) => row.id), ...dormantHolding('merged')],
  };
}

/** Removes each row that holds the text whole, dormant copies too, so `hippo dormant restore`
 * cannot bring it back; the merged rows above them have gone by then. */
function removeWholeRows(
  db: DatabaseSyncLike,
  { tenantId, actor, reason }: RowsLeaving,
  { live, dormantIds }: Holders,
): string[] {
  // A raw row is append-only: archiving is its one removal path, and its savepoint nests in this
  // write scope. One call, since each call reads the whole text index.
  const rawIds = live.filter((row) => row.kind === 'raw').map((row) => row.id);
  if (rawIds.length > 0) {
    archiveRawMemories(db, rawIds, { reason, who: actor, derivedDone: true });
  }
  for (const row of live) {
    if (row.kind === 'raw') continue;
    // The one reject_value row is the trail for these removals, so no forget row each.
    deleteEntryCore(db, row.id, tenantId, {
      actor,
      suppressForgetAudit: true,
      derivedDone: true,
    });
  }
  for (const id of dormantIds) deleteDormantRow(db, tenantId, id);
  return rawIds;
}

// After the commit, on the same handle: a purged raw mirror is stamped so the reaper skips it, and
// one that stays is logged.
export function purgeRemovedMirrors(
  db: DatabaseSyncLike,
  files: StoreFiles,
  removal: Pick<Removal, 'removedIds' | 'removedRawIds'>,
  logPrefix: string,
): void {
  const rawIds = new Set(removal.removedRawIds);
  for (const id of removal.removedIds) {
    const isRaw = rawIds.has(id);
    const purge = { id, isRaw, logPrefix };
    const mirrorOk = purgeMirrorBestEffort(files.hippoRoot, purge);
    if (mirrorOk && isRaw) markMirrorCleaned(db, parseMemoryId(id), handleStamp(db));
  }
  // The successors of merged rows, and the sources those freed.
  deferDueMirrors(files);
}

/** The rows a rejection found unlocked, and the test each must still pass to go. */
interface FoundHolders {
  readonly rejection: Rejection;
  readonly digest: string;
  readonly holdsValue: HoldsValue;
  readonly found: string[];
}

/** One removal of many rows: whose rows, and the test for the texts that go out of merged ones. */
export interface RowsLeaving extends Pick<RowRemoval, 'ownScope' | 'stays'> {
  readonly tenantId: string;
  readonly actor: string;
  readonly reason: string;
  readonly holds: (text: string) => boolean;
}

/** Removes the holders and what hippo made from them, in the caller's transaction; what hippo made
 * is looked for one time for all of them. */
export function removeRows(db: DatabaseSyncLike, leaving: RowsLeaving, holders: Holders): Removal {
  const { tenantId, actor, holds, ownScope, stays } = leaving;
  const { live, dormantIds, mergedIds } = holders;
  const wholeIds = [...live.map((row) => row.id), ...dormantIds];
  const asleep = dormantSnapshotsByIds(db, tenantId, dormantIds);
  const derived = removeDerivedRows(db, {
    tenantId,
    ids: wholeIds,
    actor,
    ownScope,
    stays,
    rejected: { holds, mergedIds },
    leaveIndex: true,
  });
  const removedRawIds = removeWholeRows(db, leaving, holders);
  const { removed: alongside, successorIds, dormantSuccessorIds } = derived;
  const removedIds = [...wholeIds, ...alongside.map((row) => row.id)];
  replaceFtsRows(db, [], removedIds);
  const summaries = live.filter((row) => row.dagLevel >= DAG_LEVEL.topic).map((row) => row.id);
  unlinkDormantChildrenInTx(db, tenantId, summaries);
  const whole = [...live, ...[...asleep.values()].map(({ entry }) => entry)];
  const removedRows = { whole, alongside };
  return { removedIds, removedRawIds, successorIds, dormantSuccessorIds, removedRows };
}

/** One short write scope: every found row that still holds the text goes, with one reject_value
 * audit row. */
function removeHolders(
  db: DatabaseSyncLike,
  { rejection, digest, holdsValue, found }: FoundHolders,
): Removal {
  return withWriteScope(db, 'reject_value', () => {
    const { tenantId, actor, memoryId } = rejection;
    const holders = heldUnderLock(db, rejection, holdsValue, found);
    const removal = removeRows(db, { ...rejection, holds: holdsValue }, holders);
    const { removedIds } = removal;
    // Still inside the write scope: a failed audit row is reported and the removal commits without
    // it.
    audit(db, 'reject_value', {
      tenantId,
      actor,
      targetId: memoryId,
      metadata: { digest, removedIds, count: removedIds.length },
    });
    return removal;
  });
}

/** Commits the rejected-value row first, so every later write refuses the text; walks the
 * tenant's rows a page at a time with no lock held; then removes each holder in reach (live or
 * dormant, whole or merged) in one short write scope. A failure past the first commit leaves the
 * text refused and its holders kept; rejecting again removes them. */
function applyRejection(
  db: DatabaseSyncLike,
  files: StoreFiles,
  rejection: Rejection,
): AppliedRejection {
  const { tenantId, actor, reason, memoryId } = rejection;
  const row = memoryId === undefined ? undefined : entryRejectRow(db, memoryId);
  const content = rejectedText(
    { ...rejection, memoryId: memoryId === undefined ? undefined : parseMemoryId(memoryId) },
    row,
  );
  // An id reject of a lead-in row names that row's identity; a value reject names the content.
  const leadIn = ownLeadIn({ leadIn: row?.lead_in }) || null;
  const digest = tombstoneDigest({ content, leadIn });
  const rejectedAt = files.clock().toISOString();
  withWriteScope(db, 'reject_value_row', () => {
    insertRejectedValue(db, {
      tenantId,
      digest,
      reason,
      rejectedBy: actor,
      rejectedAt,
      sourceMemoryId: memoryId ?? null,
      normalizedChars: normalizeValueForRejection(identityText({ content, leadIn })).length,
    });
    const said = { content, leadIn, source: row?.source, tags: parseJsonArray(row?.tags_json) };
    markForgotten(db, { tenantId, row: said, root: digest, places: [EVERYWHERE] });
  });
  // SHORTCUT: hashes every text of the tenant, a page at a time with no lock held; a digest column
  // needs a schema migration, held until approved.
  const holdsValue: HoldsValue = (text, lead) =>
    rowDigests({ content: text, leadIn: lead }).includes(digest);
  const found = listHolderIds(db, rejection, holdsValue);
  const removal = removeHolders(db, { rejection, digest, holdsValue, found });
  purgeRemovedMirrors(db, files, removal, 'hippo reject');
  return { digest, content, ...removal, leadInOnly: leadIn !== null };
}

/** Deletes the tenant's one rejected value whose digest starts with `digestPrefix` and writes
 * its unreject_value audit row. No match, or more than one, writes nothing. */
function liftRejection(
  db: DatabaseSyncLike,
  tenantId: string,
  digestPrefix: string,
  actor: string,
): LiftedRejection {
  const matches = listRejectedValues(db, tenantId).filter((r) => r.digest.startsWith(digestPrefix));
  const target = matches[0];
  if (target === undefined) return { status: 'not_found' };
  if (matches.length > 1) return { status: 'ambiguous', candidates: matches };

  withWriteScope(db, 'lift_rejection', () => {
    deleteRejectedValue(db, tenantId, target.digest);
    liftMarks(db, tenantId, target.digest);
    audit(db, 'unreject_value', {
      tenantId,
      actor,
      targetId: target.sourceMemoryId ?? undefined,
      metadata: { digest: target.digest, reason: target.reason },
    });
  });
  return { status: 'ok', digest: target.digest, reason: target.reason };
}

export function refusedAmong(db: DatabaseSyncLike, checks: readonly RejectionCheck[]): boolean[] {
  return checks.map(({ tenantId, entryId, content, leadIn }) => {
    try {
      checkRejectionGuard(db, { tenantId, entryId, content, leadIn });
      return false;
    } catch (err) {
      if (err instanceof RejectedValueError) return true;
      throw err;
    }
  });
}

export function sqliteRejections({ on, files }: Handles): Rejections {
  return {
    ...bound<Pick<Rejections, 'apply'>>(
      on,
      { apply: (db, ...args) => applyRejection(db, files, ...args) },
      openStore,
    ),
    ...bound<Pick<Rejections, 'lift' | 'list'>>(
      on,
      { lift: liftRejection, list: listRejectedValues },
      openStore,
    ),
    ...bound<Required<Pick<Rejections, 'refusedAmong' | 'forgottenAmong'>>>(on, {
      refusedAmong,
      forgottenAmong,
    }),
  };
}
