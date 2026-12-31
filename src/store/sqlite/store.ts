// The built-in SQLite adapter behind the store port.
import { countAmbient } from './recall/ambient.js';
import type { SqliteStoreOptions } from './runtime/grant.js';
import { globalRootIn } from '../../host/agent-homes.js';
import { realpathOfNearest } from '../../host/real-path.js';
import { ambientRefusal } from '../../base/scope/read-admission.js';
import { readApiKeyRecord } from './keys/auth.js';
import { existsSync } from 'node:fs';
import { appendAuditEvents, listAuditEvents } from './audit/audit.js';
import { getHippoDbPath, type DatabaseSyncLike, type RequestStores } from '../../db/index.js';
import { activeGoalsWithPolicies, sqliteGoals } from './sessions/goals.js';
import { planningFallacyEvidence } from './learning/planning-fallacy-evidence.js';
import { recordTokenUse } from './ledger/token-ledger.js';
import { listAmbientCandidates, listContextCandidates, schemaFit } from './recall/candidates.js';
import { readEntriesInIdOrder, listFreshRawMemories } from './entries/entry-reads.js';
import { listEntriesWhere } from './entries/entry-filter.js';
import { sqliteAgentImport } from './maintenance/agent-import.js';
import { sqliteCaptures } from './capture/captures.js';
import { sqliteCompactionHooks } from './capture/compaction-hooks.js';
import { sqliteAsks } from './records/asks.js';
import { sqliteCards } from './records/cards.js';
import { sqliteConflicts } from './review/conflicts.js';
import { sqliteDormant } from './dormant/dormant.js';
import { sqliteRejections } from './review/rejections.js';
import { sqliteFailureLog } from './capture/failure-log.js';
import { sqliteCompactions } from './capture/compactions.js';
import { sqliteReports } from './reports/reports.js';
import { sqliteSessions, listSessionEvents } from './sessions/sessions.js';
import { sqliteConnectorEvents } from './connectors/connector-events.js';
import { sqliteConnectorWrites } from './connectors/connector-writes.js';
import { sqliteHeldWrites } from './connectors/held-writes.js';
import { sqliteConsolidation } from './consolidation/consolidation.js';
import { sqliteLearning } from './learning/learning.js';
import { sqlitePromotion } from './sharing/promotion.js';
import { sqliteProjectTags } from './maintenance/project-tags.js';
import { sqliteSharing } from './sharing/sharing.js';
import { sqliteDiagnostics } from './maintenance/diagnostics.js';
import { sqliteEmbeddingIndex } from './vectors/embedding-index.js';
import { sqliteGraphRebuild } from './graph/graph-rebuild.js';
import { sqliteLedger } from './ledger/ledger.js';
import { sqliteFolderFiles } from './folder-files/folder-files.js';
import { sqliteDagReads } from './graph/dag-reads.js';
import { sqliteEntryWrites } from './entries/entry-writes.js';
import { sqliteAuditMaintenance } from './audit/audit-maintenance.js';
import { sqliteLessonWrites } from './learning/lesson-writes.js';
import { finishRecall, sqliteLastRecall } from './recall/last-recall.js';
import { sqliteGraphReads } from './graph/graph-reads.js';
import { sqliteObjects } from './records/objects.js';
import { sqliteQuarantine } from './connectors/quarantine.js';
import { sqliteVectorReads } from './vectors/vector-reads.js';
import { readLatestHandoff } from './sessions/handoffs.js';
import { updateStatsUnlessBusy } from './entries/index-and-stats.js';

import { sqliteKeyWrites } from './keys/keys.js';
import { type Handles, type OnHandle, readOnly, type StoreFiles } from './runtime/open.js';
import { handlesOf, openStore } from './runtime/handles.js';
import { answered, bound, skipEmpty, type Bodies } from './runtime/bound.js';
import type {
  AuditLog,
  BaseMethods,
  CaptureGroups,
  ContextReads,
  ContinuityBlock,
  FolderGroups,
  HippoStore,
  MaintenanceGroups,
  Readiness,
  SleepGroups,
  StoreGroups,
  StoreReach,
  VectorWrites,
} from '../../base/ports/store.js';
import { asHippoDb, isHippoDbStore } from './runtime/hippo-db-stores.js';
import type { Host } from '../../host/host.js';
import { isInitialized } from '../../host/project-identity.js';
import { homeProjectNames } from '../../base/scope/project-identity.js';
import { listRecallEntries } from './recall/search-rows.js';
import { readActiveTaskSnapshot } from './sessions/task-snapshots.js';
import { entriesWithoutVector, writeVectors } from './vectors/vector-index.js';
import { embedLockKey } from './vectors/embed-lock.js';
import type { ContinuityKey } from '../../base/ports/store/types.js';
import type { ProjectTagReads } from '../../base/ports/store/project-tags.js';
import type { Person } from '../../base/ports/store/person.js';

// Loaded at the first ask: no command pays for the search or the undo at its start.
function sqlitePerson(handles: Handles): Person {
  const { on, files } = handles;
  return {
    find: async (tenantId, query) => {
      const { findPerson } = await import('./maintenance/person.js');
      return bound<Pick<Person, 'find'>>(on, { find: findPerson }, openStore).find(tenantId, query);
    },
    remove: async (tenantId, query, undoPath, actor) => {
      const { removePerson, cleanFile } = await import('./maintenance/person-remove.js');
      const leaving = { tenantId, query, undoPath, actor };
      const removed = await answered(() => on((db) => removePerson(db, files, leaving), openStore));
      return { ...removed, rewritten: await cleanFile(handles) };
    },
    undo: async (tenantId, changes, actor, deletedAt) => {
      const { undoPerson } = await import('./maintenance/undo.js');
      const projectNames = homeProjectNames(await sqliteFolderFiles(handles).home());
      const run = { tenantId, changes, actor, deletedAt, projectNames };
      return answered(() => on((db) => undoPerson(db, files, run), openStore));
    },
  };
}

/** The groups that read and write hippo.db's own files beside its rows, and the rest of sleep's
 * and capture's. */
function sqliteLocalGroups(handles: Handles): SleepGroups & CaptureGroups & MaintenanceGroups {
  const { on } = handles;
  return {
    consolidation: sqliteConsolidation(handles),
    learning: sqliteLearning(handles),
    captures: sqliteCaptures(handles),
    compactionHooks: sqliteCompactionHooks(handles),
    projectTags: sqliteProjectTags(handles),
    diagnostics: sqliteDiagnostics(on),
    graphRebuild: sqliteGraphRebuild(on),
    agentImport: sqliteAgentImport(handles),
    person: sqlitePerson(handles),
    lessonWrites: sqliteLessonWrites(handles),
    auditMaintenance: sqliteAuditMaintenance(handles),
    dormant: sqliteDormant(handles),
    compactions: sqliteCompactions(handles),
    failureLog: sqliteFailureLog(on),
  };
}

export function sqliteStoreOn(handles: Handles): HippoStore & StoreGroups {
  const { on, files } = handles;
  return {
    kind: 'sqlite',
    ...sqliteLocalGroups(handles),
    ...sqliteBaseMethods(handles),
    keyWrites: sqliteKeyWrites(on),
    vectorWrites: sqliteVectorWrites(on, files.hippoRoot),
    entryWrites: {
      ...sqliteEntryWrites(handles),
      undoReplacement: async (target) => {
        const { undoReplacement } = await import('./maintenance/undo-replacement.js');
        return answered(() => on((db) => undoReplacement(db, files, target), openStore));
      },
      closeOldNote: async (close) => {
        const { closeOldNote } = await import('./maintenance/close-old-note.js');
        return answered(() => on((db) => closeOldNote(db, files, close), openStore));
      },
    },
    contextReads: sqliteContextReads(handles),
    dagReads: sqliteDagReads(on),
    auditLog: sqliteAuditLog(on),
    quarantine: sqliteQuarantine(handles),
    graphReads: sqliteGraphReads(on),
    connectorWrites: sqliteConnectorWrites(handles),
    connectorEvents: sqliteConnectorEvents(handles),
    heldWrites: sqliteHeldWrites(handles),
    objects: sqliteObjects(handles),
    readiness: sqliteReadiness(files.hippoRoot, on),
    vectors: sqliteVectorReads(handles),
    lastRecall: sqliteLastRecall(handles),
    sessions: sqliteSessions(handles),
    cards: sqliteCards(on),
    asks: sqliteAsks(on),
    goals: sqliteGoals(on),
    conflicts: sqliteConflicts(handles),
    reports: sqliteReports(handles),
    rejections: sqliteRejections(handles),
    ...sqliteFolderGroups(handles),
    close: () => answered(() => files.runtime?.held.flush(files.hippoRoot)),
  };
}

/** The groups only a store kept as files in a folder serves: its ledger, own index, promote
 * copies and sharing. */
function sqliteFolderGroups(handles: Handles): FolderGroups {
  return {
    ledger: sqliteLedger(handles.on, handles.files.opens.grant.session),
    embeddingIndex: sqliteEmbeddingIndex(handles),
    promotion: sqlitePromotion(handles),
    folderFiles: sqliteFolderFiles(handles),
    sharing: sqliteSharing(handles.on),
  };
}

const baseReadsBodies: Bodies<
  Pick<BaseMethods, 'findApiKey' | 'activeGoals' | 'planningFallacyEvidence'>
> = {
  findApiKey: readApiKeyRecord,
  activeGoals: activeGoalsWithPolicies,
  planningFallacyEvidence: planningFallacyEvidence,
};

const entryReadsBodies: Bodies<
  Pick<BaseMethods, 'searchRecallEntries' | 'entriesByIds' | 'entriesWhere' | 'freshRawEntries'>
> = {
  searchRecallEntries: listRecallEntries,
  entriesByIds: readEntriesInIdOrder,
  entriesWhere: listEntriesWhere,
  freshRawEntries: listFreshRawMemories,
};

function storeFilesBodies(
  files: StoreFiles,
): Bodies<Pick<BaseMethods, 'continuity' | 'bumpRecallStats' | 'bumpRemembered'>> {
  return {
    continuity: (db, ...args) => continuity(db, files, ...args),
    // Both follow a committed write or a finished read, whose answer a busy counter must not take.
    bumpRecallStats: (db, recalled) =>
      updateStatsUnlessBusy(db, files, { recalled }, `recalled ${recalled}`),
    bumpRemembered: (db, count) =>
      updateStatsUnlessBusy(db, files, { remembered: count }, `saved ${count}`),
  };
}

const recallWritesBodies: Bodies<Pick<BaseMethods, 'appendAuditEvents' | 'recordTokens'>> = {
  appendAuditEvents: appendAuditEvents,
  recordTokens: recordTokenUse,
};

function sqliteBaseMethods({ on, files }: Handles): BaseMethods {
  const writes = bound(on, recallWritesBodies);
  return {
    ...bound(on, baseReadsBodies),
    ...bound(on, entryReadsBodies, openStore),
    ...bound(on, storeFilesBodies(files), openStore),
    ...writes,
    appendAuditEvents: skipEmpty(writes.appendAuditEvents, () => undefined),
    // It strengthens, so it scores by the store's strength model.
    ...bound<Pick<BaseMethods, 'finishRecall'>>(on, {
      finishRecall: (db, recall) => {
        finishRecall(db, files, recall);
      },
    }),
  };
}

// The key is the embedding index's own lock key, so the vector groups and embeddingIndex share a queue.
function sqliteVectorWrites(on: OnHandle, hippoRoot: string): VectorWrites {
  return {
    ...bound<Omit<VectorWrites, 'indexKey'>>(on, { entriesWithoutVector, writeVectors }),
    // Resolved at use, as the handle is: building a store reads no path.
    indexKey: async () => embedLockKey(hippoRoot),
  };
}

function sqliteAuditLog(on: OnHandle): AuditLog {
  return bound<AuditLog>(on, { listAuditEvents });
}

function sqliteReadiness(hippoRoot: string, on: OnHandle): Readiness {
  return {
    ping: () =>
      answered(() => {
        // A probe must not create the store; the first write does, so a root with none yet is
        // ready.
        if (!existsSync(getHippoDbPath(hippoRoot))) return;
        on((db) => {
          db.prepare('SELECT 1').get();
        });
      }),
  };
}

export interface SqliteReachOptions {
  readonly hippoRoot: string;
  readonly store: HippoStore;
  readonly shared?: boolean;
  readonly openGlobal?: (root: string) => HippoStore & StoreGroups;
  readonly host: Host;
}

export function sqliteReach({
  hippoRoot,
  store,
  shared,
  host,
  openGlobal = (root) => sqliteStore(root, { globalRoot: host.globalRoot() }),
}: SqliteReachOptions): StoreReach {
  const other = isHippoDbStore(store) ? undefined : store;
  const sharedStore = shared === true || host.isSharedStore(hippoRoot);
  const globalRoot = host.globalRoot();
  const ownsGlobal = !sharedStore && other === undefined;
  const canReadGlobal = ownsGlobal && isInitialized(globalRoot);
  const globalTarget = ownsGlobal ? { root: globalRoot, store: openGlobal(globalRoot) } : undefined;
  const reach: StoreReach = {
    hasLocal: other !== undefined || isInitialized(hippoRoot),
    isGlobal: host.isGlobalRoot(hippoRoot),
    shared: sharedStore,
    isHippoDb: other === undefined,
    globalTarget,
  };
  if (!canReadGlobal) return reach;
  return { ...reach, global: { root: globalRoot, store: openGlobal(globalRoot) } };
}

/** hippo.db as `hippo doctor` and `hippo support-bundle` read it: diagnostics and the
 * project-tag reads on read-only handles, so a check never creates or migrates the store it
 * inspects. */
export function sqliteDiagnosticsStore(
  hippoRoot: string,
  globalRoot: string,
): Pick<StoreGroups, 'diagnostics'> & ProjectTagReads {
  const handles = handlesOf(hippoRoot, { globalRoot });
  const { on } = handles;
  return {
    diagnostics: sqliteDiagnostics(on),
    projectTags: sqliteProjectTags(handles, readOnly),
    ...bound<Pick<ProjectTagReads, 'entriesWhere'>>(
      on,
      { entriesWhere: listEntriesWhere },
      readOnly,
    ),
    auditLog: bound<ProjectTagReads['auditLog']>(on, { listAuditEvents }, readOnly),
  };
}

// Non-enumerable, so a caller's spread copy of the store is not reopened as sqliteStore's own.
const REOPEN = Symbol('sqliteStore reopen');
const storeRoots = new WeakMap<HippoStore, string>();

type Reopening = Pick<SqliteStoreOptions, 'session'> | Pick<SqliteStoreOptions, 'globalRoot'>;

/** A store sqliteStore built, with how to build it again on one session's handles. */
interface Reopenable {
  readonly [REOPEN]: (
    over: Reopening,
    rootOf?: (hippoRoot: string) => string,
  ) => HippoStore & StoreGroups;
}

function isReopenable(store: HippoStore): store is HippoStore & Reopenable {
  return Object.hasOwn(store, REOPEN);
}

/** The built-in store on hippo.db under `hippoRoot`, scored by `opts`' rules and opened with its
 * runtime and session. */
export function sqliteStore(hippoRoot: string, opts: SqliteStoreOptions): HippoStore & StoreGroups {
  globalRootIn('sqliteStore', opts);
  const store = asHippoDb(sqliteStoreOn(handlesOf(hippoRoot, opts)));
  const reopen: Reopenable[typeof REOPEN] = (over, rootOf = (at) => at) =>
    sqliteStore(rootOf(hippoRoot), { ...opts, ...over });
  Object.defineProperty(store, REOPEN, { value: reopen });
  storeRoots.set(store, hippoRoot);
  return store;
}

export function ownSqliteStoreRoot(store: HippoStore): string | undefined {
  return storeRoots.get(store);
}

/** `store` on `session`'s handles when sqliteStore built it, so a pass of many calls opens
 * hippo.db once; any other store, a caller's copy of one included, as it is. */
export function inSqliteSession<S extends HippoStore>(store: S, session: RequestStores): S {
  // SAFETY: only sqliteStore's own result carries the reopen, which builds that same store on
  // another session.
  return isReopenable(store) ? (store[REOPEN]({ session }) as S) : store;
}

export function pinnedSqliteStore<S extends HippoStore>(store: S, globalRoot: string): S {
  // SAFETY: as inSqliteSession, the reopen builds the same store, on its folder's real path.
  return isReopenable(store) ? (store[REOPEN]({ globalRoot }, realpathOfNearest) as S) : store;
}

const contextReadsBodies: Bodies<Omit<ContextReads, 'ambientTallies' | 'contextCandidates'>> = {
  ambientCandidates: (db, tenantId, { admit, ...request }) =>
    listAmbientCandidates(db, tenantId, { ...request, judge: (e) => ambientRefusal(e, admit) }),
  schemaFit: schemaFit,
};

function sqliteContextReads({ on, files }: Handles): ContextReads {
  return {
    ...bound(on, contextReadsBodies, openStore),
    ...bound<Pick<ContextReads, 'ambientTallies' | 'contextCandidates'>>(
      on,
      {
        ambientTallies: (db, ...args) => countAmbient(db, files, ...args),
        contextCandidates: (db, ...args) => listContextCandidates(db, files.strength, ...args),
      },
      openStore,
    ),
  };
}

/** sqliteStore's continuity read, for the synchronous recall that cannot await the port. */
function continuity(
  db: DatabaseSyncLike,
  files: StoreFiles,
  tenantId: string,
  eventLimit: number,
  key: ContinuityKey | null,
): ContinuityBlock {
  const activeSnapshot = readActiveTaskSnapshot(db, files, tenantId, key);
  const sessionId = activeSnapshot?.sessionId ?? undefined;
  return {
    activeSnapshot,
    sessionHandoff: sessionId
      ? readLatestHandoff(db, { tenantId, sessionId, opts: {}, key })
      : null,
    recentSessionEvents: sessionId
      ? listSessionEvents(db, tenantId, { session_id: sessionId, limit: eventLimit })
      : [],
  };
}
