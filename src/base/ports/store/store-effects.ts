// The effect of every store method, by group, assembled from the port files; WORKER_OPS derives
// from it.
import { AGENT_IMPORT_EFFECTS } from './agent-import.js';
import { AUDIT_LOG_EFFECTS, AUDIT_MAINTENANCE_EFFECTS } from './audit.js';
import { CAPTURES_EFFECTS, COMPACTIONS_EFFECTS, COMPACTION_HOOKS_EFFECTS } from './capture.js';
import { ASKS_EFFECTS } from './asks.js';
import { CARDS_EFFECTS } from './cards.js';
import { CONFLICTS_EFFECTS } from './conflicts.js';
import {
  CONNECTOR_EVENTS_EFFECTS,
  CONNECTOR_WRITES_EFFECTS,
  HELD_WRITES_EFFECTS,
} from './connectors.js';
import { CONSOLIDATION_EFFECTS } from './consolidation.js';
import { CONTEXT_READS_EFFECTS, DAG_READS_EFFECTS } from './context-reads.js';
import { DIAGNOSTICS_EFFECTS, READINESS_EFFECTS } from './diagnostics.js';
import { DORMANT_EFFECTS } from './dormant.js';
import { ENTRY_WRITES_EFFECTS, LESSON_WRITES_EFFECTS } from './entry-writes.js';
import { FOLDER_FILES_EFFECTS } from './folder-files.js';
import { GOALS_EFFECTS } from './goals.js';
import { GRAPH_READS_EFFECTS, GRAPH_REBUILD_EFFECTS } from './graph.js';
import { KEY_WRITES_EFFECTS } from './keys.js';
import { LEARNING_EFFECTS } from './learning.js';
import { LEDGER_EFFECTS } from './ledger.js';
import { OBJECTS_EFFECTS } from './objects.js';
import { PROJECT_TAGS_EFFECTS } from './project-tags.js';
import { QUARANTINE_EFFECTS } from './quarantine.js';
import { LAST_RECALL_EFFECTS } from './recall-writes.js';
import { FAILURE_LOG_EFFECTS, REJECTIONS_EFFECTS } from './rejections.js';
import { REPORTS_EFFECTS } from './reports.js';
import { SESSIONS_EFFECTS } from './sessions.js';
import { PROMOTION_EFFECTS, SHARING_EFFECTS } from './sharing.js';
import { EMBEDDING_INDEX_EFFECTS, VECTORS_EFFECTS, VECTOR_WRITES_EFFECTS } from './vectors.js';
import type { MethodEffects } from './effects.js';
import type { Person } from './person.js';
import type { BaseMethods, StoreGroups } from '../store.js';

/** What each base method does to the store; every adapter honours it. */
export const BASE_EFFECTS = {
  findApiKey: 'read',
  searchRecallEntries: 'read',
  entriesByIds: 'read',
  entriesWhere: 'read',
  activeGoals: 'read',
  freshRawEntries: 'read',
  continuity: 'read',
  planningFallacyEvidence: 'read',
  appendAuditEvents: 'write',
  finishRecall: 'write',
  bumpRecallStats: 'write',
  bumpRemembered: 'write',
  recordTokens: 'write',
} as const satisfies MethodEffects<BaseMethods>;

/** Every store method's effect, by group, as the port files state them. */
export const STORE_EFFECTS = {
  base: BASE_EFFECTS,
  vectors: VECTORS_EFFECTS,
  keyWrites: KEY_WRITES_EFFECTS,
  vectorWrites: VECTOR_WRITES_EFFECTS,
  entryWrites: ENTRY_WRITES_EFFECTS,
  contextReads: CONTEXT_READS_EFFECTS,
  dagReads: DAG_READS_EFFECTS,
  auditLog: AUDIT_LOG_EFFECTS,
  quarantine: QUARANTINE_EFFECTS,
  graphReads: GRAPH_READS_EFFECTS,
  objects: OBJECTS_EFFECTS,
  readiness: READINESS_EFFECTS,
  connectorWrites: CONNECTOR_WRITES_EFFECTS,
  connectorEvents: CONNECTOR_EVENTS_EFFECTS,
  heldWrites: HELD_WRITES_EFFECTS,
  lastRecall: LAST_RECALL_EFFECTS,
  auditMaintenance: AUDIT_MAINTENANCE_EFFECTS,
  lessonWrites: LESSON_WRITES_EFFECTS,
  sessions: SESSIONS_EFFECTS,
  cards: CARDS_EFFECTS,
  asks: ASKS_EFFECTS,
  goals: GOALS_EFFECTS,
  conflicts: CONFLICTS_EFFECTS,
  dormant: DORMANT_EFFECTS,
  reports: REPORTS_EFFECTS,
  rejections: REJECTIONS_EFFECTS,
  failureLog: FAILURE_LOG_EFFECTS,
  compactions: COMPACTIONS_EFFECTS,
  ledger: LEDGER_EFFECTS,
  embeddingIndex: EMBEDDING_INDEX_EFFECTS,
  promotion: PROMOTION_EFFECTS,
  folderFiles: FOLDER_FILES_EFFECTS,
  sharing: SHARING_EFFECTS,
  consolidation: CONSOLIDATION_EFFECTS,
  learning: LEARNING_EFFECTS,
  captures: CAPTURES_EFFECTS,
  compactionHooks: COMPACTION_HOOKS_EFFECTS,
  projectTags: PROJECT_TAGS_EFFECTS,
  diagnostics: DIAGNOSTICS_EFFECTS,
  graphRebuild: GRAPH_REBUILD_EFFECTS,
  agentImport: AGENT_IMPORT_EFFECTS,
  // Stated here: a port file of types alone adds no module to a command's start.
  person: { find: 'read', remove: 'write', undo: 'write' } as const satisfies MethodEffects<Person>,
} as const satisfies { readonly [G in keyof StoreGroups]: MethodEffects<StoreGroups[G]> } & {
  readonly base: MethodEffects<BaseMethods>;
};
