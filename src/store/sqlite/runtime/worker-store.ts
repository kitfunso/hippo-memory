// hippo.db as serve() runs it by default: every method in the op table answers from a worker
// thread, and the server thread's own part of the store refuses to open hippo.db.
import { existsSync } from 'node:fs';
import { getHippoDbPath, SERVER_DB_WAIT_MS } from '../../../db/index.js';
import { requestExpiry } from '../../../base/errors/http-errors.js';
import { currentRequestId, type RequestLimits } from '../../../base/util/request-scope.js';
import type {
  HippoStore,
  Readiness,
  StoreGroups,
  StoredPart,
  StoredParts,
  VectorReads,
} from '../../../base/ports/store.js';
import { createSqliteExecutor, type ExecutorOptions, type SqliteExecutor } from './executor.js';
import { sqliteStore, sqliteStoreOn } from '../store.js';
import type { StoreRules } from '../../../base/ports/infra.js';
import type { Ledger } from '../../../base/ports/store/ledger.js';
import { StoreRuntime } from '../../../db/store-runtime.js';
import { type VectorPack, vectorViewsOf } from './vector-pack.js';
import {
  type OpPlaces,
  type OpRoute,
  type WorkerBase,
  type WorkerGroup,
  WORKER_OPS,
} from './worker-ops.js';
import { asHippoDb } from './hippo-db-stores.js';
import { handlesOf } from './handles.js';
import type { SqliteStoreOptions } from './grant.js';
import { realpathOfNearest, type RealPath } from '../../../host/real-path.js';

/** The worker a call goes to and the request it answers. */
interface Sender {
  readonly executor: SqliteExecutor;
  readonly limits: RequestLimits;
}

// Non-enumerable marks on their owners: a worker store, and each method that answers from a worker
// with how to make it again for another request's limits.
const OFF_LOOP = Symbol('answers from workers');
const REBIND = Symbol('worker call rebind');

interface Rebindable {
  readonly [REBIND]: (limits: RequestLimits) => Function;
}

function isRebindable<V>(value: V): value is V & Function & Rebindable {
  return value instanceof Function && Object.hasOwn(value, REBIND);
}

function markOffLoop<S extends HippoStore>(store: S): S {
  Object.defineProperty(store, OFF_LOOP, { value: true });
  return store;
}

/** Whether `store` answers its methods from worker threads. */
export function runsOffLoop(store: HippoStore): boolean {
  return Object.hasOwn(store, OFF_LOOP);
}

function send<T>(
  { executor, limits }: Sender,
  op: string,
  args: readonly unknown[],
  mode: OpRoute,
): Promise<T> {
  const { deadline, signal } = limits;
  const call = executor.call<T>(op, args, {
    mode,
    requestId: currentRequestId(),
    deadlineAt: deadline?.at,
    signal,
  });
  if (deadline === undefined) return call;
  return deadline.track(
    call.catch(<E>(err: E) => {
      throw requestExpiry(limits, err) ?? err;
    }),
  );
}

function workerCall(sender: Sender, op: string, mode: OpRoute): Function {
  const call = (...args: unknown[]) => send(sender, op, args, mode);
  const rebind: Rebindable[typeof REBIND] = (limits) => workerCall({ ...sender, limits }, op, mode);
  Object.defineProperty(call, REBIND, { value: rebind });
  return call;
}

/** `inProcess` with each method the op table places on a worker answered from one, so a new
 * method of a group needs its tag and no body here. */
function onWorkers<G>(sender: Sender, group: WorkerGroup, places: OpPlaces<G>, inProcess: G): G {
  const moved = Object.entries<OpRoute>(places).map(([method, place]) => [
    method,
    workerCall(sender, `${group}.${method}`, place),
  ]);
  return { ...inProcess, ...Object.fromEntries(moved) };
}

type SentParts = {
  readonly [P in StoredPart]: (ids: readonly string[]) => Promise<Map<string, StoredParts[P]>>;
};

// Stored vectors come back as one moved buffer, and the port's Map of views is rebuilt here. No ids
// reads nothing, as in process.
function storedOnWorkers(sender: Sender): VectorReads['stored'] {
  const mode = WORKER_OPS.vectors.stored;
  const sent: SentParts = {
    vectors: async (ids) =>
      vectorViewsOf(await send<VectorPack>(sender, 'vectors.stored', ['vectors', ids], mode)),
    particles: (ids) => send(sender, 'vectors.stored', ['particles', ids], mode),
  };
  const stored: VectorReads['stored'] = async (part, ids) =>
    ids.length === 0 ? new Map() : sent[part](ids);
  const rebind: Rebindable[typeof REBIND] = (limits) => storedOnWorkers({ ...sender, limits });
  Object.defineProperty(stored, REBIND, { value: rebind });
  return stored;
}

function pilotArmOnWorkers(sender: Sender): Ledger['pilotArm'] {
  const booking = WORKER_OPS.ledger.pilotArm;
  const pilotArm: Ledger['pilotArm'] = (tenantId, sessionId, rateBp, opts) =>
    send(
      sender,
      'ledger.pilotArm',
      [tenantId, sessionId, rateBp, opts],
      opts.write ? booking : 'warm-read',
    );
  const rebind: Rebindable[typeof REBIND] = (limits) => pilotArmOnWorkers({ ...sender, limits });
  Object.defineProperty(pilotArm, REBIND, { value: rebind });
  return pilotArm;
}

function withPilotArm<G extends Pick<StoreGroups, 'ledger'>>(sender: Sender, groups: G): G {
  return { ...groups, ledger: { ...groups.ledger, pilotArm: pilotArmOnWorkers(sender) } };
}

function vectorGroups(sender: Sender, inProcess: VectorReads): Pick<StoreGroups, 'vectors'> {
  return {
    vectors: {
      ...onWorkers(sender, 'vectors', WORKER_OPS.vectors, inProcess),
      stored: storedOnWorkers(sender),
    },
  };
}

// A probe must not create the store, and a worker's first job sets it up, so a root with no
// hippo.db is ready before any thread starts.
function probing(hippoRoot: string, served: Readiness): Readiness {
  const ping = async (): Promise<void> => {
    if (existsSync(getHippoDbPath(hippoRoot))) await served.ping();
  };
  const rebind: Rebindable[typeof REBIND] = (limits) =>
    probing(hippoRoot, { ping: rebound(served.ping, limits) }).ping;
  Object.defineProperty(ping, REBIND, { value: rebind });
  return { ping };
}

/** The groups with a body of their own below: base sits on the store itself, vectors rebuild a
 * Map, readiness is probed. */
type CustomGroup = 'base' | 'vectors' | 'readiness';
type PlainGroup = Exclude<WorkerGroup, CustomGroup>;

const isPlainGroup = (group: WorkerGroup): group is PlainGroup =>
  group !== 'base' && group !== 'vectors' && group !== 'readiness';

// SAFETY: Object.keys of the WORKER_OPS literal lists exactly its WorkerGroup keys.
const PLAIN_GROUPS = (Object.keys(WORKER_OPS) as WorkerGroup[]).filter(isPlainGroup);

/** Every other group, wrapped the same way; the op table's `satisfies` check makes a group it
 * misses a compile error. */
function plainGroups(sender: Sender, inProcess: StoreGroups): Pick<StoreGroups, PlainGroup> {
  const wrapped = PLAIN_GROUPS.map((group) => [
    group,
    onWorkers(sender, group, WORKER_OPS[group], inProcess[group]),
  ]);
  // SAFETY: each entry pairs a group name with that group's own wrapped methods, so the object has
  // every PlainGroup key.
  return Object.fromEntries(wrapped) as Pick<StoreGroups, PlainGroup>;
}

/** The rules a worker store's threads open with, and the server's runtime its checkpoints run
 * under. */
export interface WorkerStoreOptions extends StoreRules {
  readonly runtime?: StoreRuntime | undefined;
  readonly globalRoot: string;
}

/** `sqliteStore` with every method the op table places on a worker answered from one; close()
 * closes `executor` and resolves once its threads have exited. `executor` defaults to threads of
 * the store's own, with the server's lock wait; `opts` must hold the rules it was built with. */
export function workerSqliteStore(
  hippoRoot: string,
  executor: SqliteExecutor,
  { runtime, ...rules }: WorkerStoreOptions,
): HippoStore & StoreGroups {
  // A method the op table missed would run here, on the server thread, where every open of this
  // part refuses.
  const inProcess = sqliteStoreOn(handlesOf(hippoRoot, { ...rules, runtime, workerOnly: true }));
  const sender: Sender = { executor, limits: {} };
  const store: HippoStore & StoreGroups = {
    ...inProcess,
    ...onWorkers<WorkerBase>(sender, 'base', WORKER_OPS.base, inProcess),
    ...vectorGroups(sender, inProcess.vectors),
    ...withPilotArm(sender, plainGroups(sender, inProcess)),
    readiness: probing(
      hippoRoot,
      onWorkers(sender, 'readiness', WORKER_OPS.readiness, inProcess.readiness),
    ),
    close: () => executor.close(),
  };
  return asHippoDb(markOffLoop(store));
}

function rebound<V>(value: V, limits: RequestLimits): V {
  // SAFETY: a rebind makes the same worker call again, so the new function has the old one's
  // signature.
  return isRebindable(value) ? (value[REBIND](limits) as V) : value;
}

function isPlainObject<V>(value: V): value is V & object {
  return value instanceof Object && Object.getPrototypeOf(value) === Object.prototype;
}

function reboundGroup<V>(value: V, limits: RequestLimits): V {
  if (!isPlainObject(value)) return rebound(value, limits);
  // SAFETY: a group keeps its keys, each method rebound to the same signature.
  return Object.fromEntries(Object.entries(value).map(([k, m]) => [k, rebound(m, limits)])) as V;
}

/** `store` with each worker call, its groups' too, bound to one request's `limits`; any other
 * member stays as it is, so a store a caller patched keeps its patches. */
export function storeForRequest<S extends HippoStore>(store: S, limits: RequestLimits): S {
  if (!runsOffLoop(store)) return store;
  const bound: Partial<S> = { ...store };
  // SAFETY: Object.keys lists the store's own string keys, which are keys of S.
  for (const key of Object.keys(store) as (keyof S)[]) {
    bound[key] = reboundGroup(store[key], limits);
  }
  // SAFETY: every own string key of `store` was copied above; its marks are non-enumerable, so
  // markOffLoop sets the off-loop mark again.
  return markOffLoop(bound as S);
}

export function ledgerForRequest(store: HippoStore & StoreGroups, limits: RequestLimits): Ledger {
  return runsOffLoop(store) ? reboundGroup(store.ledger, limits) : store.ledger;
}

const VISITED_POOL_IDLE_STOP_MS = 30 * 60_000;

export interface GlobalStores {
  readonly open: (root: string, real?: RealPath) => HippoStore & StoreGroups;
  /** Resolves once `root`'s pool has a reader thread up; at once for stores on the server thread. */
  readonly readerUp: (root: string, real?: RealPath) => Promise<void>;
  readonly close: () => Promise<void>;
}

export interface WriterStores extends GlobalStores {
  readonly setUp: (root: string, real?: RealPath) => Promise<void>;
}

interface WorkerPoolStore {
  readonly store: HippoStore & StoreGroups;
  readonly executor: SqliteExecutor;
}

async function setUpOnWorker(dir: string, executorOpts: ExecutorOptions): Promise<void> {
  const executor = createSqliteExecutor(dir, executorOpts);
  try {
    await executor.setUp();
  } finally {
    await executor.close();
  }
}

function inProcessStores(executorOpts: ExecutorOptions, rules: SqliteStoreOptions): WriterStores {
  const setUps = new Map<string, Promise<void>>();
  return {
    open: (root) => sqliteStore(root, { ...rules, busyWaitMs: SERVER_DB_WAIT_MS }),
    readerUp: () => Promise.resolve(),
    setUp(root, real = realpathOfNearest) {
      const dir = real(root);
      const known = setUps.get(dir);
      if (known !== undefined) return known;
      const running = setUpOnWorker(dir, executorOpts);
      setUps.set(dir, running);
      running.catch(() => setUps.delete(dir));
      return running;
    },
    close: async () => {
      await Promise.allSettled(setUps.values());
    },
  };
}

/** On threads of their own when `served` answers from workers; each is built at first use, since
 * the global store can appear while the server runs. Beside any other store, a global one opens
 * on the server thread at the server's wait. */
export function globalStoresFor(served: HippoStore, executorOpts: ExecutorOptions): WriterStores {
  const { runtime, strength, lossAversionRatio, fakeNowMs, globalRoot } = executorOpts;
  const rules = { runtime, strength, lossAversionRatio, fakeNowMs, globalRoot };
  if (!runsOffLoop(served)) return inProcessStores(executorOpts, rules);
  const opened = new Map<string, WorkerPoolStore>();
  const poolAt = (root: string, real: RealPath = realpathOfNearest): WorkerPoolStore => {
    const dir = real(root);
    const known = opened.get(dir);
    if (known !== undefined) return known;
    const idleStopMs = executorOpts.idleStopMs ?? VISITED_POOL_IDLE_STOP_MS;
    const executor = createSqliteExecutor(dir, { ...executorOpts, idleStopMs });
    const made = { store: workerSqliteStore(dir, executor, rules), executor };
    opened.set(dir, made);
    return made;
  };
  return {
    open: (root, real) => poolAt(root, real).store,
    readerUp: (root, real) => poolAt(root, real).executor.readerUp(),
    setUp: (root, real) => poolAt(root, real).executor.setUp(),
    async close() {
      const closing = [...opened.values()];
      opened.clear();
      await Promise.all(closing.map(({ store }) => store.close()));
    },
  };
}

export function readerStoresFor(served: HippoStore, executorOpts: ExecutorOptions): GlobalStores {
  if (runsOffLoop(served)) return globalStoresFor(served, { ...executorOpts, readOnly: true });
  const runtime = new StoreRuntime({ readOnly: true, sealed: executorOpts.sealed });
  const { strength, lossAversionRatio, fakeNowMs, globalRoot } = executorOpts;
  const busyWaitMs = SERVER_DB_WAIT_MS;
  const rules = { runtime, strength, lossAversionRatio, fakeNowMs, globalRoot, busyWaitMs };
  return {
    open: (root) => sqliteStore(root, rules),
    readerUp: () => Promise.resolve(),
    close: async () => runtime.closeNow(),
  };
}
