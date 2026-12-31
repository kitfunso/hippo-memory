import { isGeneratedSummary, type MemoryEntry } from '../../../base/memory/entry.js';
import { isImport } from '../../../base/memory/agent-memory-tools.js';
import type {
  NotTaken,
  Removal,
  RemovalAsk,
  StayingNotes,
} from '../../../base/ports/store/project-removal.js';
import type { ProjectTagScope } from '../../../base/ports/store/project-tags.js';
import { readerMayChange, type ScopeReader } from '../../../base/scope/recall-scope.js';
import {
  isFtsAvailable,
  withWriteScope,
  withWriteScopeOr,
  type DatabaseSyncLike,
} from '../../../db/index.js';
import { markMirrorsDue } from '../../../db/due-mirrors.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { fallbackOrigin } from '../../../host/host.js';
import { realpathOfNearest } from '../../../host/real-path.js';
import { appendAuditEvents } from '../audit/audit.js';
import { deleteDormantRow, dormantSnapshotsByIds, entryField } from '../dormant/dormant-rows.js';
import { MEMORY_BACKED_TABLES, memoriesBackingAmong } from '../entries/delete-and-batch.js';
import { readEntriesByIds } from '../entries/entry-reads.js';
import { deleteRowButWordsInTx } from '../entries/entry-writes.js';
import { removeDerivedRows, type SourcesLeaving } from '../entries/merge-sources.js';
import { archiveRawMemories, refuseRelearning } from '../entries/raw-archive.js';
import { deferDueMirrors } from '../folder-files/due-mirrors.js';
import type { StoreFiles } from '../runtime/open.js';
import { saveRemoval, lastCopies } from './removal-backup.js';

type Notes = ReadonlyMap<string, MemoryEntry>;

const IDS = 'SELECT value FROM json_each(?)';
const SHARED_COPY = `LIKE 'shared:%'`;
// Summaries sit two levels above a fact; the bound only stops a bad link.
const MAX_LEVELS_ABOVE = 8;
// The removal's own audit row names every row, so removeDerivedRows writes none for each.
const ONE_AUDIT_ROW: SourcesLeaving['rejected'] = { holds: () => false, mergedIds: [] };

/** The rows of `ids`, live or faded; a live row outranks a snapshot under its id. */
function notesByIds(db: DatabaseSyncLike, tenantId: string, ids: readonly string[]): Notes {
  const faded = [...dormantSnapshotsByIds(db, tenantId, ids)];
  return new Map([
    ...faded.map(([id, { entry }]) => [id, entry] as const),
    ...readEntriesByIds(db, ids, tenantId),
  ]);
}

const idsOf = (rows: unknown[]): string[] =>
  // SAFETY: every caller selects one TEXT NOT NULL column as id.
  (rows as Array<{ id: string }>).map((row) => row.id);

/** The notes a removal is asked for: a project's own, or those of the named copies still shared. */
function askedNotes(db: DatabaseSyncLike, tenantId: string, ask: RemovalAsk): Notes {
  const { project, copies } = ask;
  const live = copies ? `id IN (${IDS}) AND source ${SHARED_COPY}` : 'origin_project = ?';
  const faded = copies
    ? `id IN (${IDS}) AND ${entryField('source')} ${SHARED_COPY}`
    : `${entryField('origin_project')} = ?`;
  const asked = copies ? JSON.stringify(copies.ids) : project;
  const rows = cachedStatement(
    db,
    `SELECT id FROM memories WHERE tenant_id = ? AND ${live}
     UNION SELECT id FROM dormant_memories WHERE tenant_id = ? AND ${faded}`,
  ).all(tenantId, asked, tenantId, asked);
  const notes = notesByIds(db, tenantId, idsOf(rows));
  // A note that faded here can come back live under its project's new name: it is that project's.
  return copies ? notes : new Map([...notes].filter(([, row]) => row.originProject === project));
}

const mayChange = (reader: ScopeReader, row: MemoryEntry): boolean =>
  readerMayChange(reader, { scope: row.scope ?? null, owner: row.owner ?? null });

const isMadeByHippo = (row: MemoryEntry): boolean =>
  row.source === 'consolidation' || Boolean(row.extractedFrom) || isGeneratedSummary(row);

/** The generated summaries over `rows`: each quotes the facts under it. */
function summariesAbove(
  db: DatabaseSyncLike,
  tenantId: string,
  rows: readonly MemoryEntry[],
): MemoryEntry[] {
  const found = new Map<string, MemoryEntry>();
  let under = rows;
  for (let level = 0; level < MAX_LEVELS_ABOVE && under.length > 0; level++) {
    const ids = under.flatMap((row) => row.dagParentId || []);
    under = [...readEntriesByIds(db, ids, tenantId).values()].filter((row) => !found.has(row.id));
    for (const row of under.filter(isGeneratedSummary)) found.set(row.id, row);
  }
  return [...found.values()];
}

/** What went, by id, and the ids of the rows that the removal itself wrote. */
interface Taken {
  readonly gone: Map<string, MemoryEntry>;
  readonly written: Set<string>;
}

interface Remover extends ProjectTagScope {
  readonly ownScope: string | null;
}

/** Takes out what hippo made from `notes`, and returns the generated summaries over all of that. */
function removeMadeFrom(
  db: DatabaseSyncLike,
  by: Remover,
  notes: Notes,
  { gone, written }: Taken,
): Notes {
  const summaries = new Map<string, MemoryEntry>();
  let next = [...notes.values()];
  while (next.length > 0) {
    const ids = next.map((row) => row.id);
    const done = removeDerivedRows(db, { ...by, ids, rejected: ONE_AUDIT_ROW });
    for (const id of [...done.successorIds, ...done.dormantSuccessorIds]) written.add(id);
    for (const row of done.removed) gone.set(row.id, row);
    next = summariesAbove(db, by.tenantId, [...next, ...done.removed]).filter(
      (row) => !notes.has(row.id) && !summaries.has(row.id) && !gone.has(row.id),
    );
    for (const row of next) summaries.set(row.id, row);
  }
  return summaries;
}

/** The reason in the archive row of each raw note that a removal takes. */
const REASON = 'its project was removed';

/** Deletes the rows themselves, live or faded, each as `hippo forget` does. */
function removeRows(db: DatabaseSyncLike, { tenantId, actor, ownScope }: Remover, notes: Notes) {
  const live = readEntriesByIds(db, [...notes.keys()], tenantId);
  const raw = [...live.values()].filter((row) => row.kind === 'raw').map((row) => row.id);
  if (raw.length > 0) archiveRawMemories(db, raw, { reason: REASON, who: actor, ownScope });
  for (const row of live.values()) {
    if (row.kind === 'raw') continue;
    refuseRelearning(db, row, actor);
    deleteRowButWordsInTx(db, row, actor);
  }
  for (const id of notes.keys()) deleteDormantRow(db, tenantId, id);
}

function dropSearchWords(db: DatabaseSyncLike, ids: readonly string[]): void {
  // A plain delete: a failure must roll the removal back, or the words stay in the index.
  if (!isFtsAvailable(db)) return;
  cachedStatement(db, `DELETE FROM memories_fts WHERE id IN (${IDS})`).run(JSON.stringify(ids));
}

/** Takes the asked notes out, again for as long as a joined note leaves a new one of the project. */
function takeOut(db: DatabaseSyncLike, by: Remover, ask: RemovalAsk): Notes {
  const taken: Taken = { gone: new Map(), written: new Set() };
  for (;;) {
    const asked = askedNotes(db, by.tenantId, ask);
    const left = [...asked.keys()].find((id) => taken.gone.has(id));
    if (left !== undefined) throw new Error(`memory ${left} could not be removed`);
    const backed = memoriesBackingAmong(db, [...asked.keys()]);
    const take = new Map(
      [...asked].filter(([id, row]) => !backed.has(id) && mayChange(ask.reader, row)),
    );
    if (take.size === 0) break;
    const summaries = removeMadeFrom(db, by, take, taken);
    const rows = new Map([...take, ...summaries]);
    removeRows(db, by, rows);
    for (const [id, row] of rows) taken.gone.set(id, row);
  }
  for (const id of taken.written) taken.gone.delete(id);
  const ids = [...taken.gone.keys(), ...taken.written];
  // A joined note's successor can go in a later turn of the loop, so only a row that stands keeps its words.
  const standing = readEntriesByIds(db, ids, by.tenantId);
  dropSearchWords(
    db,
    ids.filter((id) => !standing.has(id)),
  );
  markMirrorsDue(db, ids);
  return taken.gone;
}

/** The notes still there after a removal, by the reason they stay. */
function stayingOf(notes: Notes, reader: ScopeReader): StayingNotes {
  const reachable = [...notes.values()].filter((row) => mayChange(reader, row)).length;
  return { record: reachable, reader: notes.size - reachable };
}

const PROJECT_TABLES = {
  handoffs: 'session_handoffs',
  snapshots: 'task_snapshots',
  failures: 'failure_log',
  compactions: 'compactions',
} as const;

const countOf = (db: DatabaseSyncLike, sql: string, ...values: string[]): number =>
  // SAFETY: an aggregate with no GROUP BY always answers one row.
  Number((cachedStatement(db, sql).get(...values) as { c: number | bigint }).c);

interface Named {
  readonly tenantId: string;
  readonly project: string;
  /** The store is that project's own, so its rows with no project name are the project's too. */
  readonly own: boolean;
}

/** The sessions of the session log that the project's notes, handoffs and records name; every one in
 * the project's own store. */
function projectSessions(db: DatabaseSyncLike, { tenantId, project, own }: Named): number {
  if (own) {
    const all = 'SELECT COUNT(DISTINCT session_id) AS c FROM session_events WHERE tenant_id = ?';
    return countOf(db, all, tenantId);
  }
  // Plain `?`: Node 22.16 reads `?1` as a name and refuses a value by position.
  const named = [
    ...Object.values(PROJECT_TABLES).map((table) => `SELECT session_id FROM ${table}`),
    'SELECT source_session_id FROM memories',
  ].map((from) => `${from} WHERE tenant_id = ? AND origin_project = ?`);
  return countOf(
    db,
    `SELECT COUNT(DISTINCT session_id) AS c FROM session_events WHERE tenant_id = ? AND session_id IN (
       ${named.join(' UNION ')})`,
    tenantId,
    ...named.flatMap(() => [tenantId, project]),
  );
}

/** The records of the store that name a note; a deleted note leaves its record without one. */
const linkedRecords = (db: DatabaseSyncLike): number =>
  MEMORY_BACKED_TABLES.map((table) =>
    countOf(db, `SELECT COUNT(*) AS c FROM ${table} WHERE memory_id IS NOT NULL`),
  ).reduce((sum, n) => sum + n, 0);

const compactionTexts = (db: DatabaseSyncLike, tenantId: string): number =>
  countOf(
    db,
    `SELECT COUNT(*) AS c FROM compactions
     WHERE tenant_id = ? AND COALESCE(summary, items_json) IS NOT NULL`,
    tenantId,
  );

/** What stands under the project's name and no removal of notes takes; `sessions` is read before it. */
function notTaken(
  db: DatabaseSyncLike,
  { tenantId, project, own }: Named,
  sessions: number,
  staying: Notes,
): NotTaken {
  const rows = (table: string): number =>
    countOf(
      db,
      `SELECT COUNT(*) AS c FROM ${table}
       WHERE tenant_id = ? AND (origin_project = ?${own ? ' OR origin_project IS NULL' : ''})`,
      tenantId,
      project,
    );
  const ids = JSON.stringify([...staying.keys()]);
  const records = MEMORY_BACKED_TABLES.map(
    (table) =>
      [
        table,
        countOf(db, `SELECT COUNT(*) AS c FROM ${table} WHERE memory_id IN (${IDS})`, ids),
      ] as const,
  );
  return {
    sessions,
    handoffs: rows(PROJECT_TABLES.handoffs),
    snapshots: rows(PROJECT_TABLES.snapshots),
    failures: rows(PROJECT_TABLES.failures),
    compactions: rows(PROJECT_TABLES.compactions),
    records: Object.fromEntries(records.filter(([, count]) => count > 0)),
  };
}

const LEFT = `SELECT COUNT(*) AS c FROM memories
  WHERE tenant_id = ? AND origin_project = ? AND superseded_by IS NULL`;

type Takes = Extract<Removal, { state: 'takes' }>;
type Counted = Omit<Takes, 'store' | 'backup' | 'copyBackup'>;
type Taking = { state: 'none' } | { state: 'stays'; stays: StayingNotes } | Counted;

/** Takes the notes out inside the caller's transaction and says what went and what stays. */
function takeNotes(
  db: DatabaseSyncLike,
  { host, hippoRoot }: StoreFiles,
  scope: ProjectTagScope,
  ask: RemovalAsk,
): Taking {
  const { tenantId } = scope;
  const { project } = ask;
  if (askedNotes(db, tenantId, ask).size === 0) return { state: 'none' };
  const named = { tenantId, project, own: project === fallbackOrigin(host, hippoRoot) };
  const sessions = projectSessions(db, named);
  const linked = linkedRecords(db);
  const texts = compactionTexts(db, tenantId);
  const asleep = cachedStatement(
    db,
    'SELECT id FROM dormant_memories WHERE tenant_id = ? AND id NOT IN (SELECT id FROM memories)',
  );
  const fadedBefore = new Set(idsOf(asleep.all(tenantId)));
  const rows = [...takeOut(db, { ...scope, ownScope: ask.reader.ownScope }, ask).values()];
  const staying = askedNotes(db, tenantId, ask);
  const stays = stayingOf(staying, ask.reader);
  if (rows.length === 0) return { state: 'stays', stays };
  const count = (holds: (row: MemoryEntry) => boolean): number => rows.filter(holds).length;
  return {
    state: 'takes',
    rows,
    faded: count((row) => fadedBefore.has(row.id)),
    raw: count((row) => row.kind === 'raw'),
    made: count(isMadeByHippo),
    imported: count((row) => isImport(row.source)),
    unlinked: linked - linkedRecords(db),
    emptied: texts - compactionTexts(db, tenantId),
    stays,
    left: countOf(db, LEFT, tenantId, ask.copies?.name ?? project),
    notTaken: notTaken(db, named, sessions, staying),
  };
}

/** A trial under the same write lock finds the original rows before a cascade changes their links. */
export function removeNotes(
  db: DatabaseSyncLike,
  files: StoreFiles,
  scope: ProjectTagScope,
  ask: RemovalAsk,
): Removal {
  const store = realpathOfNearest(files.hippoRoot);
  const trial = () =>
    withWriteScopeOr<never, Taking>(db, 'remove_project_trial', (rollback) =>
      rollback(takeNotes(db, files, scope, ask)),
    );
  if (ask.dryRun) return { store, ...trial() };
  const done = withWriteScope(db, 'remove_project', (): Removal => {
    const taken = trial();
    const { tenantId, actor } = scope;
    const { project, copies } = ask;
    if (taken.state !== 'takes') {
      const copyBackup = copies && lastCopies(db, tenantId, project, copies.of);
      return { store, ...taken, copyBackup };
    }
    const { rows, faded, raw, made, stays } = taken;
    const removedIds = rows.map((row) => row.id);
    const saved = saveRemoval(db, files, tenantId, ask, removedIds);
    const gone = takeOut(db, { ...scope, ownScope: ask.reader.ownScope }, ask);
    if (gone.size !== rows.length || removedIds.some((id) => !gone.has(id))) {
      throw new Error('The removal changed. Nothing was removed.');
    }
    const metadata = {
      ...saved.audit,
      project,
      ...(copies && { copiesOf: copies.of }),
      notes: rows.length,
      faded,
      raw,
      made,
      stays,
      removedIds,
    };
    appendAuditEvents(db, [{ tenantId, actor, op: 'project_remove', metadata }]);
    const copyBackup = copies && { ...saved.audit, file: saved.data };
    return { store, ...taken, backup: saved.path, copyBackup };
  });
  if (done.state === 'takes') deferDueMirrors(files);
  return done;
}
