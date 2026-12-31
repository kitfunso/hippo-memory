// The one module outside the SQLite adapter that names it: each composition root opens the default
// store, its request sessions, its store runtime and its server runtime here, so a second adapter
// changes this file and no root (.dependency-cruiser.cjs). The exit hooks live here too, since the
// store layers install none.
import type { StoreRules } from '../base/ports/infra.js';
import type { PersonFileStore } from '../base/ports/store/person.js';
import { hippoHomeDir } from '../host/agent-homes.js';
import { realpathOfNearest } from '../host/real-path.js';
import type { HippoStore, StoreGroups } from '../base/ports/store-index.js';
import {
  initStore,
  sqliteServerRuntime,
  sqliteStore as sqliteStoreWith,
  loadPersonFiles,
  StoreRuntime,
  type ServerRuntimeOptions,
  type SqliteServerRuntime,
  type StoreRuntimeOptions,
} from '../store/sqlite/index.js';

export {
  askingNearestFirst,
  inSqliteSession as inStoreSession,
  runSqliteBatch as runStoreBatch,
  runSqliteHookRequest as runStoreHookRequest,
  runSqliteRequest as runStoreRequest,
  saveVectorGraphFile,
  claimFolderRows,
  sqliteDashboardReads as defaultDashboardReads,
  sqliteDiagnosticsStore as defaultDiagnostics,
  sqliteImportFiles as defaultImportFiles,
  sqliteImportStores as defaultImportStores,
  sqliteReach as defaultReach,
  sqliteStore as defaultStore,
  tenantOfApiKey,
  withSharedStoreHandles,
  type HookStores,
  type RequestStores as StoreSession,
  type ResolveOptions,
  type ServerRuntimeOptions,
  type SqliteServerRuntime as ServerRuntime,
  type SqliteStoreOptions as StoreOptions,
  type StoreRuntime,
} from '../store/sqlite/index.js';
export { recallProjectSql } from '../store/sqlite/index.js';
// The vector rules ./store-kit publishes under the names they have here.
export {
  decodeVector,
  EMBEDDING_MODEL_META_KEY,
  encodeVector,
  OTHER_STORE_MARKER,
  rankVectorRows,
  type VectorMatch,
  type VectorRow,
} from '../store/sqlite/index.js';
export {
  readDeliveryEvidence,
  type BetterSqliteReadHandle,
  type LedgerReadHandle,
} from '../store/sqlite/index.js';

/** The default store as ./store-kit publishes it, with only the rules an add-on picks: a runtime
 * or a session belongs to a composition root, and the published entries export neither. */
export const publishedDefaultStore: (
  hippoRoot: string,
  rules?: StoreRules,
) => HippoStore & StoreGroups = (root, rules) =>
  sqliteStoreWith(realpathOfNearest(root), {
    ...rules,
    globalRoot: realpathOfNearest(hippoHomeDir()),
  });

/** initStore as ./store-kit publishes it: the folder's own setup, with no runtime or session
 * option, which belong to a composition root. */
export const publishedInitStore: (hippoRoot: string) => void = (root) =>
  initStore(root, { globalRoot: hippoHomeDir() });

/** Runs `fn` on a store runtime of its own, disposed with the work `fn` detached on it once `fn`
 * settles, or closed by its exit hook if the process exits first. */
export async function withStoreRuntime<T>(
  fn: (runtime: StoreRuntime) => Promise<T>,
  opts: StoreRuntimeOptions = {},
): Promise<T> {
  const runtime = new StoreRuntime(opts);
  const onExit = (): void => runtime.closeNow();
  process.once('exit', onExit);
  try {
    return await fn(runtime);
  } finally {
    try {
      await runtime.dispose();
    } finally {
      process.off('exit', onExit);
    }
  }
}

/** hippo.db as a server serves it, with an exit hook that closes what the server opened if
 * close() never runs. */
export function defaultServerRuntime(
  hippoRoot: string,
  opts: ServerRuntimeOptions = {},
): SqliteServerRuntime {
  const runtime = sqliteServerRuntime(hippoRoot, opts);
  const onExit = (): void => runtime.closeOnExit();
  process.once('exit', onExit);
  return {
    ...runtime,
    close: async (settleWithinMs) => {
      process.off('exit', onExit);
      await runtime.close(settleWithinMs);
    },
  };
}

/** The text-file side of forgetting a person, for the store under `root`. */
export async function personFileStore(root: string, tenantId: string): Promise<PersonFileStore> {
  const { sqlitePersonFiles } = await loadPersonFiles();
  return sqlitePersonFiles(realpathOfNearest(root), tenantId, {
    globalRoot: realpathOfNearest(hippoHomeDir()),
  });
}
