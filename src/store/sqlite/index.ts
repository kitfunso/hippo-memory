// The SQLite adapter's door: a composition root takes hippo.db's store, its setup, reach, dashboard
// reads, request sessions and server runtime from these names alone, so the modules behind them and
// src/db change without a root noticing (.dependency-cruiser.cjs).
export { inSqliteSession, sqliteDiagnosticsStore, sqliteReach, sqliteStore } from './store.js';
export { initStore } from './runtime/handles.js';
export { sqliteDashboardReads } from './reports/dashboard-reads.js';
export { claimFolderRows } from './maintenance/claim-folder-rows.js';
/** Loaded on first use: only forgetting a person needs it. */
export const loadPersonFiles = () => import('./maintenance/person-file-store.js');
export { sqliteImportFiles } from './maintenance/import-files.js';
export { sqliteImportStores } from './maintenance/agent-import-stores.js';
export {
  openSqliteSession,
  runSqliteBatch,
  runSqliteHookRequest,
  runSqliteRequest,
  type RequestPreset,
} from './runtime/request-scope.js';
export {
  sqliteServerRuntime,
  type HookStores,
  type ServerRuntimeOptions,
  type SqliteServerRuntime,
} from './runtime/server-runtime.js';
export type { SqliteStoreOptions } from './runtime/grant.js';
export { StoreRuntime, type StoreRuntimeOptions } from '../../db/store-runtime.js';
export type { RequestStores } from '../../db/index.js';
export { tenantOfApiKey, type ResolveOptions } from './runtime/tenant.js';
export { askingNearestFirst } from './vectors/vector-reads.js';
export {
  readDeliveryEvidence,
  type BetterSqliteReadHandle,
  type LedgerReadHandle,
} from './ledger/delivery-evidence.js';
export { saveVectorGraphFile } from './vectors/vector-graph-file.js';
export { OTHER_STORE_MARKER, withSharedStoreHandles } from '../../db/index.js';
// The ./store-kit entry's vector rules, so an add-on store keeps hippo.db's bytes and ranking.
export { decodeVector, EMBEDDING_MODEL_META_KEY, encodeVector } from '../../db/vector-store.js';
export { recallProjectSql } from './runtime/rule-sql.js';
export { rankVectorRows, type VectorMatch, type VectorRow } from '../../db/vector-match.js';
