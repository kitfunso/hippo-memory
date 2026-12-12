// What a server serves hippo.db with, built in one place: the worker store, the connection held
// beside it, the global stores and the worker counts, so a server root never names the executor or
// the holder.
import { existsSync } from 'node:fs';
import { createHost, type Host } from '../../../host/host.js';
import type { HippoStore, StoreReach } from '../../../base/ports/store.js';
import type { StoreGroups } from '../../../base/ports/store-index.js';
import type { Ledger } from '../../../base/ports/store/ledger.js';
import { createSqliteExecutor, type ExecutorOptions } from './executor.js';
import { workerCounts } from './executor-counts.js';
import { isHippoDbStore } from './hippo-db-stores.js';
import { createStoreHolder, type StoreHolder } from './held-connection.js';
import { inSqliteSession, ownSqliteStoreRoot, pinnedSqliteStore, sqliteReach } from '../store.js';
import { runSqliteRequest } from './request-scope.js';
import {
  type GlobalStores,
  type WriterStores,
  globalStoresFor,
  ledgerForRequest,
  readerStoresFor,
  storeForRequest,
  workerSqliteStore,
} from './worker-store.js';
import { realpathOfNearest, type RealPath } from '../../../host/real-path.js';
import { hippoHomeDir } from '../../../host/agent-homes.js';
import { StoreRuntime } from '../../../db/store-runtime.js';
import { getHippoDbPath, type RequestStores } from '../../../db/index.js';
import type { RequestLimits } from '../../../base/util/request-scope.js';
import { log } from '../../../base/util/log.js';

export interface ServerRuntimeOptions extends Omit<ExecutorOptions, 'globalRoot'> {
  /** Served in place of hippo.db's worker store; the caller built it, so close() leaves it open. */
  readonly store?: HippoStore | undefined;
}

export interface HookStores {
  readonly reader: HippoStore & StoreGroups;
  readonly sealedReader: HippoStore & StoreGroups;
  readonly writer: HippoStore & StoreGroups;
  readonly readerLedger: Ledger;
  readonly sealedReaderLedger: Ledger;
  readonly readerUp: () => Promise<void>;
  readonly sealedReaderUp: () => Promise<void>;
}

/** The served store and what a listener calls around each response; close() ends it all, the
 * held connection last. */
export interface SqliteServerRuntime extends Omit<StoreHolder, 'release'> {
  readonly storeDir: string;
  readonly globalRoot: string;
  readonly store: HippoStore;
  /** The Host this server root keeps for its life; its ports and every reach share it. */
  readonly host: Host;
  /** The store is hippo.db rather than a caller's own, so its folder's config.json decides
   * shared-ness. */
  readonly onHippoDb: boolean;
  /** The served store as one request calls it: each call to a worker carries the request's
   * deadline and signal, and an in-process store opens on the request's session. */
  readonly storeFor: <S extends HippoStore>(
    store: S,
    limits: RequestLimits,
    session?: RequestStores,
  ) => S;
  /** What a request's store call reaches, probed per request (`shared` is the transport's flag). */
  readonly reachOf: (shared: boolean, limits: RequestLimits, session?: RequestStores) => StoreReach;
  readonly hookStores: (
    root: string,
    limits: RequestLimits,
    session?: RequestStores,
    real?: RealPath,
  ) => HookStores;
  readonly hookSetUp: (root: string, real?: RealPath) => Promise<void>;
  readonly builtInKeys: boolean;
  /** Runs one request on a session of the server's runtime, so its in-process opens reuse the
   * runtime's idle handles. */
  readonly runRequest: <T>(run: (session: RequestStores) => Promise<T>) => Promise<T>;
  /** What the store workers of this process refused, expired and replaced; /health reports them. */
  readonly workerCounts: Readonly<typeof workerCounts>;
  /** Keeps the work a request starts and does not wait on, such as an embed; close() settles it. */
  readonly detached: Pick<StoreRuntime, 'detach'>;
  /** Waits up to `settleWithinMs` for the detached work, then closes the stores, the held
   * connection last. */
  readonly close: (settleWithinMs: number) => Promise<void>;
  /** What the root's exit hook runs when the process exits before close(): the held writes and
   * handles of the server's store runtime. */
  readonly closeOnExit: () => void;
}

/** `own` as one request calls it: worker calls carry the request's limits, and an in-process
 * store opens on its session. */
function boundToRequest<S extends HippoStore>(
  own: S,
  limits: RequestLimits,
  session?: RequestStores,
): S {
  const bound = storeForRequest(own, limits);
  return session === undefined ? bound : inSqliteSession(bound, session);
}

/** Detached work still writes through the stores, so it settles before they close; one past the
 * bound fails against the closed stores, and DetachedSet logs it. */
async function settleDetached(runtime: StoreRuntime, withinMs: number): Promise<void> {
  const left = await runtime.settle(withinMs);
  if (left === 0) return;
  const line = `shutdown: ${left} handed-off task(s) still running after ${withinMs} ms; closing the stores`;
  log.warn(line, { left });
}

interface ServedStore {
  readonly storeDir: string;
  readonly store: HippoStore;
  readonly own?: HippoStore & StoreGroups;
  readonly ownSetUp?: () => Promise<void>;
  readonly builtInKeys: boolean;
}

function servedStore(
  hippoRoot: string,
  given: HippoStore | undefined,
  rules: ExecutorOptions,
): ServedStore {
  const storeDir = realpathOfNearest(hippoRoot);
  if (given !== undefined) {
    const store = pinnedSqliteStore(given, rules.globalRoot);
    return { storeDir, store, builtInKeys: ownSqliteStoreRoot(store) === storeDir };
  }
  const executor = createSqliteExecutor(storeDir, rules);
  const own = workerSqliteStore(storeDir, executor, rules);
  return { storeDir, store: own, own, ownSetUp: () => executor.setUp(), builtInKeys: true };
}

function hookSetUpOf(
  { storeDir, ownSetUp }: ServedStore,
  writers: WriterStores,
): SqliteServerRuntime['hookSetUp'] {
  return async (root, real = realpathOfNearest) => {
    if (!existsSync(getHippoDbPath(root))) return;
    if (ownSetUp !== undefined && real(root) === storeDir) await ownSetUp();
    else await writers.setUp(root, real);
  };
}

function reachOfServed(
  { storeDir, store }: ServedStore,
  globalStores: GlobalStores,
  host: Host,
): SqliteServerRuntime['reachOf'] {
  return (shared, limits, session) =>
    sqliteReach({
      hippoRoot: storeDir,
      store,
      shared,
      openGlobal: (root) => boundToRequest(globalStores.open(root), limits, session),
      host,
    });
}

interface HookPools {
  readonly readers: GlobalStores;
  readonly sealedReaders: GlobalStores;
  readonly writerAt: (root: string, real?: RealPath) => HippoStore & StoreGroups;
}

function hookStoresOf({
  readers,
  sealedReaders,
  writerAt,
}: HookPools): SqliteServerRuntime['hookStores'] {
  return (root, limits, session, real) => ({
    get reader() {
      return storeForRequest(readers.open(root, real), limits);
    },
    get sealedReader() {
      return storeForRequest(sealedReaders.open(root, real), limits);
    },
    get writer() {
      return boundToRequest(writerAt(root, real), limits, session);
    },
    get readerLedger() {
      return ledgerForRequest(readers.open(root, real), limits);
    },
    get sealedReaderLedger() {
      return ledgerForRequest(sealedReaders.open(root, real), limits);
    },
    readerUp: () => readers.readerUp(root, real),
    sealedReaderUp: () => sealedReaders.readerUp(root, real),
  });
}

/** hippo.db under `hippoRoot` as a server runs it: `opts.store` when given, else a worker store
 * on `opts`' executor. */
export function sqliteServerRuntime(
  hippoRoot: string,
  opts: ServerRuntimeOptions = {},
): SqliteServerRuntime {
  const { store: given, ...executorOpts } = opts;
  const globalRoot = realpathOfNearest(hippoHomeDir());
  const runtime = new StoreRuntime();
  const host = createHost(globalRoot);
  const rules = { ...executorOpts, runtime, globalRoot };
  const served = servedStore(hippoRoot, given, rules);
  const { storeDir, store, own } = served;
  const globalStores = globalStoresFor(store, rules);
  const readers = readerStoresFor(store, rules);
  const sealedReaders = readerStoresFor(store, { ...rules, sealed: true });
  const writerAt = (root: string, real: RealPath = realpathOfNearest): HippoStore & StoreGroups =>
    own !== undefined && real(root) === storeDir ? own : globalStores.open(root, real);
  const holder = createStoreHolder(storeDir, store, runtime, globalRoot);
  return {
    storeDir,
    globalRoot,
    store,
    host,
    onHippoDb: isHippoDbStore(store),
    storeFor: boundToRequest,
    reachOf: reachOfServed(served, globalStores, host),
    hookStores: hookStoresOf({ readers, sealedReaders, writerAt }),
    hookSetUp: hookSetUpOf(served, globalStores),
    builtInKeys: served.builtInKeys,
    runRequest: (run) => runSqliteRequest(run, 'server', runtime),
    workerCounts,
    detached: runtime,
    hold: holder.hold,
    afterResponse: holder.afterResponse,
    close: async (settleWithinMs) => {
      await settleDetached(runtime, settleWithinMs);
      // The store's worker threads and the pooled handles close first, so the held one is still
      // SQLite's last.
      if (given === undefined) await store.close();
      await globalStores.close();
      await readers.close();
      await sealedReaders.close();
      runtime.closeNow();
      await holder.release();
    },
    closeOnExit: () => runtime.closeNow(),
  };
}
