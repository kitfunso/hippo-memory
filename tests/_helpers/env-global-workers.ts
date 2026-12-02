import type { HippoStore } from '../../src/base/ports/store.js';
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

export function globalStoresFor(served: HippoStore, opts?: GlobalOptional<executor.ExecutorOptions>) {
  return workerStore.globalStoresFor(served, { ...opts, globalRoot: homeOf(opts) });
}

export function readerStoresFor(served: HippoStore, opts?: GlobalOptional<executor.ExecutorOptions>) {
  return workerStore.readerStoresFor(served, { ...opts, globalRoot: homeOf(opts) });
}
