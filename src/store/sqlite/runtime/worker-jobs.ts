// A store worker's side of the executor: one job at a time, on one connection the thread holds for
// its life.
import type { MessagePort } from 'node:worker_threads';
import { auditWriteFailureCount } from '../../../base/records/audit-report.js';
import { type DatabaseSyncLike, RequestStores } from '../../../db/index.js';
import { SESSION_OPEN } from '../../../db/request-stores.js';
import { type OpenedDb, shutWriteGate } from '../../../db/connect.js';
import { VectorGraphs } from '../../../db/vector-graph-index.js';
import { errorFields, log } from '../../../base/util/log.js';
import { postReply } from '../../../base/util/thread-reply.js';
import { runWithRequestId, threadClockNow } from '../../../base/util/request-scope.js';
import { DeadlineExceededError } from '../../../base/errors/http-errors.js';
import { handlesOf, initStore } from './handles.js';
import { watchCommits } from './commit-watch.js';
import { StoreRuntime } from '../../../db/store-runtime.js';
import { grantFor } from './grant.js';
import { encodeError } from './error-codec.js';
import { sqliteStoreOn } from '../store.js';
import { restoreAllTenants } from './tenant-wire.js';
import { PackedVectors, packVectors } from './vector-pack.js';
import { sqliteVectorReads } from '../vectors/vector-reads.js';
import type { StoredPart } from '../../../base/ports/store.js';
import {
  type Job,
  type OpRoute,
  type Reply,
  STORE_SETUP_OP,
  THREAD_UP_OP,
  type WorkerGroup,
  type WorkerInit,
  WORKER_OPS,
  JOB_CLAIM,
} from './worker-ops.js';

/** Every method the op table can name, on the thread's store, each run to its end on the
 * thread's one connection; stored vectors answer as a pack, which worker-store.ts turns back
 * into the port's Map. */
function workerOps(
  { hippoRoot, rules, globalRoot }: WorkerInit,
  graphs: VectorGraphs | undefined,
  session: WorkerStores,
) {
  const handles = handlesOf(hippoRoot, { ...rules, session, globalRoot });
  const store = sqliteStoreOn(handles);
  const vectors = sqliteVectorReads(handles, graphs);
  const stored = async (part: StoredPart, ids: readonly string[]) =>
    part === 'vectors' ? packVectors(await vectors.stored(part, ids)) : vectors.stored(part, ids);
  return { ...store, vectors: { ...vectors, stored } };
}

type Ops = ReturnType<typeof workerOps>;

/** The session every job of a thread opens through, so each open inside a job gets the thread's
 * one connection. */
class WorkerStores extends RequestStores {
  walPages: number | undefined;
  jobId = 0;
  readonly #init: WorkerInit;
  readonly #commitFlag: Int32Array | undefined;
  readonly #prepared = new WeakSet<DatabaseSyncLike>();
  readonly #walPagesOn = new WeakMap<DatabaseSyncLike, number>();

  constructor(init: WorkerInit, runtime: StoreRuntime) {
    // The executor sends a reader its first job only after the writer has run the setup.
    super({
      runtime,
      busyWaitMs: init.busyWaitMs,
      ...(init.mode === 'read' && { setupDoneFor: init.hippoRoot }),
    });
    this.#init = init;
    this.#commitFlag = init.commitFlag && new Int32Array(init.commitFlag);
  }

  // The one path every open of the scope takes.
  override [SESSION_OPEN](
    hippoRoot: string,
    opts: { busyWaitMs?: number | undefined; globalRoot: string },
  ): OpenedDb {
    const opened = super[SESSION_OPEN](hippoRoot, opts);
    const { db } = opened;
    if (!this.#prepared.has(db)) {
      this.#prepared.add(db);
      // A reader that could write would let a method wrongly tagged 'read' take the write lock off
      // the writer thread.
      if (this.#init.mode === 'read') shutWriteGate(db);
      const flag = this.#commitFlag;
      if (flag) watchCommits(db, () => Atomics.store(flag, 0, this.jobId));
    }
    // The connection set its own value from this thread's state, where no checkpointer ever runs.
    if (
      hippoRoot === this.#init.hippoRoot &&
      this.walPages !== undefined &&
      this.#walPagesOn.get(db) !== this.walPages
    ) {
      db.exec(`PRAGMA wal_autocheckpoint = ${this.walPages}`);
      this.#walPagesOn.set(db, this.walPages);
    }
    return opened;
  }
}

function isWorkerGroup(group: string): group is WorkerGroup {
  return Object.hasOwn(WORKER_OPS, group);
}

function runsOnWorker(group: WorkerGroup, method: string): boolean {
  const places: Readonly<Record<string, OpRoute>> = WORKER_OPS[group];
  return Object.hasOwn(places, method);
}

// NonNullable: a group may carry an optional method, which reads as `fn | undefined`.
type MethodsOf<T> = T extends T ? NonNullable<T[keyof T]> : never;

/** What a method the op table names can return. */
type Ran = ReturnType<
  MethodsOf<Ops[Exclude<WorkerGroup, 'base'>] | Pick<Ops, keyof typeof WORKER_OPS.base>>
>;

function methodsOf(ops: Ops, group: WorkerGroup) {
  // SAFETY: every group is an object of methods, and the server thread sent the arguments the
  // port's own signature for the one called took.
  return (group === 'base' ? ops : ops[group]) as Readonly<
    Record<string, ((...sent: readonly unknown[]) => Ran) | undefined>
  >;
}

/** Runs `op`; only a method the op table places on a worker can run. */
function runOp(ops: Ops, op: string, args: readonly unknown[]) {
  const [group = '', method = ''] = op.split('.');
  const run =
    isWorkerGroup(group) && runsOnWorker(group, method) ? methodsOf(ops, group)[method] : undefined;
  if (run === undefined) throw new Error(`the store worker has no op '${op}'`);
  return run(...args);
}

/** The thread's store runtime and its one session, which every job opens through. */
interface Thread {
  readonly runtime: StoreRuntime;
  readonly stores: WorkerStores;
}

async function answer(
  ops: Ops,
  { runtime, stores }: Thread,
  { hippoRoot, globalRoot }: WorkerInit,
  job: Job,
): Promise<Reply> {
  if (job.op === THREAD_UP_OP) return { id: job.id, ok: true, value: undefined, auditFailures: 0 };
  const failuresBefore = auditWriteFailureCount();
  stores.walPages = job.walPages;
  stores.jobId = job.id;
  try {
    const value = await runWithRequestId(job.requestId, () =>
      job.op === STORE_SETUP_OP
        ? initStore(hippoRoot, { session: stores, globalRoot })
        : runtime.steadyRead<unknown>(() =>
            runOp(ops, job.op, restoreAllTenants(job.args, job.allTenants)),
          ),
    );
    return {
      id: job.id,
      ok: true,
      value,
      auditFailures: auditWriteFailureCount() - failuresBefore,
    };
  } catch (err) {
    return {
      id: job.id,
      ok: false,
      error: encodeError(err),
      auditFailures: auditWriteFailureCount() - failuresBefore,
    };
  }
}

function post(port: MessagePort, reply: Reply, end: () => void): void {
  postReply(port, {
    reply,
    end,
    transfer: reply.ok && reply.value instanceof PackedVectors ? [reply.value.buffer] : [],
    failureOf: (err) =>
      ({
        id: reply.id,
        ok: false,
        error: encodeError(err),
        auditFailures: reply.auditFailures,
      }) satisfies Reply,
    what: `store worker: the reply to job ${reply.id}`,
  });
}

// Each step still closes what is left when the one before it throws, so a failed flush leaves no
// handle on the files. Held writes run first, then the thread's session closes, and closeNow finds
// no session left to close twice.
function closeThread({ runtime, stores }: Thread, port: MessagePort): void {
  try {
    runtime.held.flush();
    stores.close();
  } finally {
    try {
      runtime.closeNow();
    } finally {
      port.close();
    }
  }
}

const UNRUN = "the store worker got the job after its request's deadline, so it ran nothing";

type Claim = 'run' | 'expired' | 'dropped';

function claim({ startClaim, deadlineAt }: Job): Claim {
  if (startClaim === undefined) return 'run';
  const { waiting, started, expired } = JOB_CLAIM;
  const late = deadlineAt !== undefined && deadlineAt <= threadClockNow();
  const next = late ? expired : started;
  if (Atomics.compareExchange(new Int32Array(startClaim), 0, waiting, next) !== waiting) {
    return 'dropped';
  }
  return next === started ? 'run' : 'expired';
}

function unrun(job: Job): Reply {
  return {
    id: job.id,
    ok: false,
    error: encodeError(new DeadlineExceededError(UNRUN)),
    auditFailures: 0,
  };
}

/** Answers the thread's jobs until 'stop', which closes the connection so the thread ends with
 * no handle on the store's files. */
export function serveJobs(port: MessagePort, init: WorkerInit): void {
  const runtime = new StoreRuntime({
    readOnly: init.readOnly,
    sealed: init.sealed,
  });
  const thread: Thread = { runtime, stores: new WorkerStores(init, runtime) };
  const graphs = init.pinned
    ? new VectorGraphs(
        init.hippoRoot,
        grantFor({ session: thread.stores, globalRoot: init.globalRoot }),
        {
          threshold: init.vectorGraphThreshold,
          maxVectors: init.vectorGraphMaxVectors,
        },
      )
    : undefined;
  const ops = workerOps(init, graphs, thread.stores);
  // A thread is sent one job at a time, so only 'stop' can arrive while a vector scan yields, and
  // it waits for that job's reply.
  let last: Promise<void> = Promise.resolve();
  const stopThread = (): void => {
    graphs?.close();
    Promise.all([last, graphs?.idle()])
      .finally(() => closeThread(thread, port))
      .catch((err) => log.error('store worker: stopping the thread failed', errorFields(err)));
  };
  port.on('message', (message: Job | 'stop') => {
    if (message === 'stop') {
      stopThread();
      return;
    }
    const taken = claim(message);
    if (taken === 'dropped') return;
    if (taken === 'expired') {
      post(port, unrun(message), stopThread);
      return;
    }
    // Ends in a catch, so `last` never rejects and skips the stop; a reply that cannot be posted
    // ends the thread, so the server rejects every call left.
    last = answer(ops, thread, init, message)
      .then((reply) => post(port, reply, stopThread))
      .catch((err) =>
        log.error(`store worker: no reply was posted for job ${message.id}`, errorFields(err)),
      );
  });
}
