import * as executor from '../../src/store/sqlite/runtime/executor.js';
import * as workerStore from '../../src/store/sqlite/runtime/worker-store.js';
import { homeOf, type GlobalOptional } from './env-global-opens.js';

export function createSqliteExecutor(hippoRoot: string, opts?: GlobalOptional<executor.ExecutorOptions>) {
  return executor.createSqliteExecutor(hippoRoot, { ...opts, globalRoot: homeOf(opts) });
}

export function workerSqliteStore(
  hippoRoot: string,
  exec: executor.SqliteExecutor = createSqliteExecutor(hippoRoot),
  opts?: GlobalOptional<workerStore.WorkerStoreOptions>,
) {
  return workerStore.workerSqliteStore(hippoRoot, exec, { ...opts, globalRoot: homeOf(opts) });
}
