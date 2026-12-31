// Takes a person out of hippo.db in one write, whose undo file is on disk before the commit.
import * as path from 'node:path';
import { ConflictError } from '../../../base/errors/api-errors.js';
import type { PersonHit, PersonQuery, PersonRemoved } from '../../../base/ports/store/person.js';
import { nameForms } from '../../../base/records/person-name.js';
import { errorFields, errorMessage, log } from '../../../base/util/log.js';
import { normalizeValueForRejection } from '../../../base/records/rejection-digest.js';
import { markMirrorsDue } from '../../../db/due-mirrors.js';
import { writeBestEffort } from '../../../db/held-writes.js';
import { withWriteScopeOr, type DatabaseSyncLike } from '../../../db/index.js';
import { isFileRewritten } from '../../../db/old-text.js';
import { writeUndoFile } from '../../../host/undo-file.js';
import { sqliteConsolidation } from '../consolidation/consolidation.js';
import { audit } from '../audit/audit-event.js';
import { deleteEntryCore } from '../entries/delete-and-batch.js';
import { readEntriesByIds } from '../entries/entry-reads.js';
import { replaceFtsRows } from '../entries/entry-row.js';
import { updateStatsUnlessBusy } from '../entries/index-and-stats.js';
import { unlinkDormantChildrenInTx } from '../entries/summary-dirty.js';
import { revokeApiKey } from '../keys/auth.js';
import { EVERYWHERE, markForgotten, markNames } from '../review/forgotten.js';
import { clearNeighbours, clearNeighboursOf } from '../review/neighbour-cleanup.js';
import { insertRejectedValue } from '../review/rejection.js';
import { purgeRemovedMirrors, removeRows, type Removal } from '../review/rejections.js';
import { handleStamp } from '../runtime/handle-clock.js';
import type { Handles, StoreFiles } from '../runtime/open.js';
import { recordChanges } from './change-recorder.js';
import { isNoteTable } from './person-places.js';
import { cutHits } from './person-cut.js';
import {
  liveKeys,
  personRows,
  refusedDigests,
  searchPerson,
  type PersonRows,
  type PlacedHit,
  type PersonSearch,
} from './person.js';

const REASON = 'removed with a person';
// Each recall of an open window writes to the store, so one changed list is no reason to give up.
const UNLOCKED_SEARCHES = 3;

/** One delete of a person from one store. */
export interface PersonLeaving {
  readonly tenantId: string;
  readonly query: PersonQuery;
  readonly undoPath: string;
  readonly actor: string;
}

/** What one search found: the notes that go, and each place that names the person. */
interface Plan {
  readonly rows: PersonRows;
  readonly search: PersonSearch;
}

interface Done {
  readonly removal: Removal;
  readonly removed: Omit<PersonRemoved, 'rewritten'>;
}

const planOf = (db: DatabaseSyncLike, { tenantId, query }: PersonLeaving): Plan => ({
  rows: personRows(db, tenantId, query),
  search: searchPerson(db, tenantId, query, { changing: true }),
});

const NOTHING = { removedIds: [], changed: {}, keys: 0 };

/** The places outside the notes that go; each of them may change. */
function hitsThatStay({ rows, search }: Plan): PlacedHit[] {
  const off = new Set(rows.goes);
  return search.hits.filter(
    (hit) => hit.action !== 'stays' && !(isNoteTable(hit.table) && off.has(hit.id)),
  );
}

/** A store with nothing to change gets no lock, no undo file, no log row and no rewrite. */
const isEmpty = (db: DatabaseSyncLike, leaving: PersonLeaving, plan: Plan): boolean =>
  plan.rows.goes.length === 0 &&
  hitsThatStay(plan).length === 0 &&
  liveKeys(db, leaving.tenantId, plan.search.ids).length === 0;

/** Moves when another connection commits, and only then. */
const dataVersion = (db: DatabaseSyncLike): number =>
  Number(db.prepare('PRAGMA data_version').get()?.data_version);

/** Searches with no lock held, and again when another program wrote before the lock was here; the
 * last search holds the lock, so a busy store cannot put the delete off for ever. */
export function removePerson(
  db: DatabaseSyncLike,
  files: StoreFiles,
  leaving: PersonLeaving,
): Omit<PersonRemoved, 'rewritten'> {
  for (let tries = 1; ; tries += 1) {
    const seen = dataVersion(db);
    const plan = tries > UNLOCKED_SEARCHES ? undefined : planOf(db, leaving);
    if (plan && isEmpty(db, leaving, plan)) return NOTHING;
    const done = withWriteScopeOr(db, 'forget_person', (rollback) => {
      if (plan !== undefined && dataVersion(db) !== seen) return rollback(undefined);
      return applyPlan(db, files, leaving, plan ?? planOf(db, leaving));
    });
    if (done === undefined) continue;
    writeBestEffort('the mirrors', () =>
      purgeRemovedMirrors(db, files, done.removal, 'hippo forget --person'),
    );
    const forgotten = done.removed.removedIds.length;
    if (forgotten > 0) updateStatsUnlessBusy(db, files, { forgotten }, 'the notes are deleted');
    return done.removed;
  }
}

/** Every change of the delete, recorded; the undo file is written last, and a throw takes all back. */
function applyPlan(
  db: DatabaseSyncLike,
  files: StoreFiles,
  leaving: PersonLeaving,
  plan: Plan,
): Done {
  const { tenantId, query, undoPath, actor } = leaving;
  if (query.listed && isMore(plan, query.listed)) {
    throw new ConflictError(
      'More about this person came in after the list was shown. Run the command again to see it.',
    );
  }
  const deletedAt = handleStamp(db);
  const recording = recordChanges(db);
  try {
    const keys = revokeKeys(db, tenantId, plan.search.ids);
    dropNeighbours(db, tenantId, plan);
    const removal = removeNotes(db, leaving, plan);
    refuseTexts(db, leaving, plan);
    const changed = cutNotesAndRecords(db, leaving, plan, removal);
    const removedIds = [...new Set(removal.removedIds)];
    // An open chat can still hold what was said about the person before now.
    if (recording.changes.length > 0) markNames(db, tenantId, query.names.flatMap(nameForms));
    recording.stop();
    if (recording.changes.length > 0) {
      const records = recordsIn(changed);
      const metadata = { notes: removedIds.length, records, keys, removedIds };
      audit(db, 'forget_person', { tenantId, actor, metadata });
      writeUndoFile(undoPath, {
        run: path.basename(path.dirname(undoPath)),
        store: files.hippoRoot,
        tenant: tenantId,
        deletedAt,
        names: query.names,
        ids: query.ids,
        ended: false,
        changes: recording.changes,
      });
    }
    return { removal, removed: { removedIds, changed, keys } };
  } finally {
    recording.stop();
  }
}

/** Takes out the sentences beside other lines that name the person, whole, and those that hold a text
 * that goes. Run before the names are cut, since a sentence without the name still tells of them. */
function dropNeighbours(db: DatabaseSyncLike, tenantId: string, plan: Plan): void {
  const named = hitsThatStay(plan).filter(
    (hit) => hit.table === 'memories' && hit.column === 'lead_in',
  );
  clearNeighboursOf(
    db,
    tenantId,
    named.map((hit) => hit.id),
  );
  clearNeighbours(db, tenantId, plan.rows.whole, [EVERYWHERE]);
}

/** Whether the delete would take or change more than the person saw. */
function isMore(plan: Plan, { goes, hits }: NonNullable<PersonQuery['listed']>): boolean {
  const keyOf = ({ table, column, id }: PersonHit) => JSON.stringify([table, column, id]);
  const shown = new Set([...goes, ...hits.map(keyOf)]);
  return [...plan.rows.goes, ...hitsThatStay(plan).map(keyOf)].some((key) => !shown.has(key));
}

const recordsIn = (changed: Readonly<Record<string, number>>): number =>
  Object.entries(changed).reduce((sum, [table, n]) => (isNoteTable(table) ? sum : sum + n), 0);

function revokeKeys(db: DatabaseSyncLike, tenantId: string, ids: ReadonlySet<string>): number {
  const keyIds = liveKeys(db, tenantId, ids);
  for (const keyId of keyIds) revokeApiKey(db, keyId);
  return keyIds.length;
}

/** The one delete of the rows: the notes, what hippo made from them, and the summaries above. */
function removeNotes(
  db: DatabaseSyncLike,
  { tenantId, query, actor }: PersonLeaving,
  { rows, search }: Plan,
): Removal {
  const removal = removeRows(
    db,
    {
      tenantId,
      actor,
      reason: REASON,
      stays: new Set([...(query.keep ?? []), ...rows.recorded]),
      holds: search.named,
    },
    rows,
  );
  const above = rows.above.map((row) => row.id);
  removeSummariesAbove(db, tenantId, above, actor);
  return { ...removal, removedIds: [...new Set([...removal.removedIds, ...above])] };
}

function removeSummariesAbove(
  db: DatabaseSyncLike,
  tenantId: string,
  ids: readonly string[],
  actor: string,
): void {
  for (const id of ids) {
    deleteEntryCore(db, id, tenantId, { actor, suppressForgetAudit: true, derivedDone: true });
  }
  replaceFtsRows(db, [], ids);
  unlinkDormantChildrenInTx(db, tenantId, ids);
}

/** Makes hippo refuse the texts that go, so an import or a connector cannot bring them back. */
function refuseTexts(
  db: DatabaseSyncLike,
  { tenantId, query, actor }: PersonLeaving,
  { rows, search: { named } }: Plan,
): void {
  for (const [digest, { id, text }] of refusedDigests(db, tenantId, rows, query)) {
    if (!named(text)) {
      markForgotten(db, { tenantId, row: { content: text }, root: digest, places: [EVERYWHERE] });
    }
    insertRejectedValue(db, {
      tenantId,
      digest,
      reason: REASON,
      rejectedBy: actor,
      rejectedAt: handleStamp(db),
      sourceMemoryId: id,
      normalizedChars: normalizeValueForRejection(text).length,
    });
  }
}

/** Takes the name out of what stays, and gives the rows changed by table. */
function cutNotesAndRecords(
  db: DatabaseSyncLike,
  leaving: PersonLeaving,
  plan: Plan,
  removal: Removal,
): Record<string, number> {
  const { tenantId, query } = leaving;
  const made = [...removal.successorIds, ...removal.dormantSuccessorIds];
  const hits = [
    ...hitsThatStay(plan),
    ...(made.length > 0 ? searchPerson(db, tenantId, query, { noteIds: made }).hits : []),
  ];
  const cut = cutHits(db, { names: query.names, ids: plan.search.ids }, hits);
  replaceFtsRows(db, [...readEntriesByIds(db, cut.newTexts, tenantId).values()], cut.newTexts);
  markMirrorsDue(db, cut.noteIds);
  return cut.changed;
}

/** Writes the store's file anew when a removal asks for it, also one that a stop cut short; false
 * when another program keeps it from that. */
export async function cleanFile(handles: Handles): Promise<boolean> {
  try {
    const done = () => handles.on(isFileRewritten);
    if (done()) return true;
    await sqliteConsolidation(handles).mergeSearchIndex?.({ rewriteFile: true });
    return done();
  } catch (err) {
    log.warn(`the store file still holds old bytes: ${errorMessage(err)}`, errorFields(err));
    return false;
  }
}
