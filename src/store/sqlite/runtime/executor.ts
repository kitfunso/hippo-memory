// The server thread's side of the store workers: SQLite's synchronous statements and lock waits run
// on their threads, so the event loop keeps answering.
import * as path from 'node:path';
import { SHARE_ENV, Worker } from 'node:worker_threads';
import { addAuditWriteFailures } from '../../../base/records/audit-report.js';
import type { StoreRules } from '../../../base/ports/infra.js';
import { getHippoDbPath, SERVER_DB_WAIT_MS } from '../../../db/index.js';
import { StoreBusyError } from '../../../base/ports/store.js';
import { autoCheckpointPages } from '../../../db/wal-checkpointer.js';
import { ClientGoneError, DeadlineExceededError } from '../../../base/errors/http-errors.js';
import { DeadlineError, whenClockReaches } from '../../../base/util/deadline.js';
import { errorClassFields, errorFields, errorMessage, log } from '../../../base/util/log.js';
import { clockPassed, requestScopes } from '../../../base/util/request-scope.js';
import { decodeError } from './error-codec.js';
import { portError } from './port-errors.js';
import { workerCounts } from './executor-counts.js';
import { markAllTenants } from './tenant-wire.js';
import type { StoreRuntime } from '../../../db/store-runtime.js';
import {
  type Job,
  type OpMode,
  type OpRoute,
  type Reply,
  STORE_SETUP_OP,
  THREAD_UP_OP,
  type WorkerInit,
  JOB_CLAIM,
} from './worker-ops.js';
import { globalRootIn } from '../../../host/agent-homes.js';
import { PACKAGE_ROOT } from '../../../host/package-root.js';

// Resolved from the package root, so a server run from TypeScript source starts the same built
// file.
const WORKER_ENTRY = path.join(
  PACKAGE_ROOT,
  'dist',
  'store',
  'sqlite',
  'runtime',
  'worker-entry.js',
);

const WORKER_GONE =
  'the store worker stopped before it answered; a write it was running may or may not be saved';
const EXECUTOR_CLOSED = 'the store is closed';
const READ_ONLY_POOL = "the store's read-only workers run no write";
const QUEUE_FULL = 'the store worker has a full queue, so the call was refused before it ran';
const EXPIRED_WAITING =
  "the call was still waiting for a store worker at its request's deadline, so it never ran";
const READ_LATE = "the store did not answer the read by the request's deadline";
const READ_ABANDONED = 'the request ended, so the store stopped its read';
const WRITE_ABANDONED = 'the request ended, so the store dropped its write';
const WRITE_NOT_SAVED =
  "the store did not finish the write by the request's deadline; the write was stopped and nothing was saved";
const WRITE_UNKNOWN =
  "the store did not confirm the write by the request's deadline; it may or may not be saved";
const WRITE_UNSTARTED =
  "the store worker got the write after its request's deadline, so it never ran and nothing was saved";

// Far above any burst a healthy thread clears, small enough that a stuck thread refuses new work in
// bounded memory.
const DEFAULT_QUEUE_MAX = 256;

// How long past its deadline a write may still report its own outcome before the caller is told it
// is unknown.
const DEFAULT_WRITE_GRACE_MS = 2000;

export interface CallOptions {
  readonly mode: OpRoute;
  readonly requestId: string | undefined;
  readonly deadlineAt?: number | undefined;
  /** Aborts when the request is abandoned; a call still queued then is dropped and never runs. */
  readonly signal?: AbortSignal | undefined;
}

/** The strength model and fake clock are the root's, which each thread's store opens with. */
export interface ExecutorOptions extends StoreRules {
  /** Lock wait of each thread's connection; defaults to the server's. */
  readonly busyWaitMs?: number;
  /** Calls that may wait for one thread; the server passes HIPPO_STORE_QUEUE_MAX; defaults to
   * 256. */
  readonly queueMax?: number;
  /** How long past its deadline a write may still report its own outcome; defaults to 2000 ms. */
  readonly writeGraceMs?: number;
  /** Stored vectors a store holds before the pinned reader builds its vector graph; defaults to
   * VECTOR_GRAPH_THRESHOLD. */
  readonly vectorGraphThreshold?: number;
  /** Stored vectors past which the pinned reader keeps no graph; the server passes config
   * vectorGraph.maxVectors. */
  readonly vectorGraphMaxVectors?: number;
  /** The server's runtime: a store it checkpoints in the background gets each thread's
   * connection the larger limit. */
  readonly runtime?: StoreRuntime | undefined;
  readonly readOnly?: boolean;
  readonly sealed?: boolean;
  readonly idleStopMs?: number | undefined;
  readonly globalRoot: string;
}

export interface SqliteExecutor {
  /**
   * Runs `op` of the synchronous store on a worker thread. A throw there rejects here as an
   * instance of its own class.
   */
  call<T>(op: string, args: readonly unknown[], opts: CallOptions): Promise<T>;
  /** Resolves once every thread has exited: Windows cannot delete a store folder while a thread
   * holds its files. */
  close(): Promise<void>;
  /** Threads started and not yet exited. */
  liveThreads(): number;
  /** Resolves once a reader thread has answered; starts one when none is up, and resolves at once
   * when one is. */
  readerUp(): Promise<void>;
  setUp(): Promise<void>;
  /** Stops the writer thread as a crash would: its running and queued calls reject, and the next
   * write starts a fresh thread. */
  terminateWriter(): void;
}

interface Pending {
  readonly job: Omit<Job, 'walPages'>;
  readonly settle: (reply: Reply) => void;
  readonly fail: (err: Error) => void;
  readonly deadlineAt: number | undefined;
  readonly signal?: AbortSignal | undefined;
  timer: NodeJS.Timeout | undefined;
  unwatch: (() => void) | undefined;
  /** Set once the caller has its answer, so nothing that happens to the job later reaches it. */
  answered: boolean;
  deadlineSeen: boolean;
  leftEarly: boolean;
  startClaim: Int32Array | undefined;
}

/** One thread and the calls waiting for it; at most one job is on the thread at a time. */
interface Lane {
  readonly mode: OpMode;
  /** The reader every 'pinned-read' call goes to. */
  readonly pinned: boolean;
  readonly queue: Pending[];
  running: Pending | undefined;
  worker: Worker | undefined;
  /** The thread while it is being stopped at a deadline; its job stays `running` until it has
   * exited, so nothing is sent meanwhile. */
  stopping: Worker | undefined;
  draining: Worker | undefined;
  drainNext: boolean;
  /** The writer's commit flag: the id of the last job that may have committed. */
  commitFlag: Int32Array | undefined;
  idleTimer: NodeJS.Timeout | undefined;
}

interface LaneChoice {
  readonly lane: Lane;
  readonly spare?: Lane;
}

function laneOf(mode: OpMode, pinned = false): Lane {
  return {
    mode,
    pinned,
    queue: [],
    running: undefined,
    worker: undefined,
    stopping: undefined,
    draining: undefined,
    drainNext: false,
    commitFlag: undefined,
    idleTimer: undefined,
  };
}

// A thread that will not stop leaves a live worker behind, so the rejection is logged rather than
// dropped.
function terminateLogged(worker: Worker): void {
  worker
    .terminate()
    .catch(<E>(err: E) => log.warn('the store worker did not terminate cleanly', errorFields(err)));
}

/** Gives `pending`'s caller its one answer; a second call does nothing. */
function finish(pending: Pending, answer: () => void): void {
  if (pending.answered) return;
  pending.answered = true;
  clearTimeout(pending.timer);
  pending.unwatch?.();
  answer();
}

function pastDeadline(deadlineAt: number | undefined): boolean {
  return clockPassed(deadlineAt);
}

function endedByDeadline(signal: AbortSignal): boolean {
  const { reason } = signal;
  return reason instanceof DeadlineError || reason instanceof DeadlineExceededError;
}

function endsUnrun(pending: Pending): boolean {
  return pastDeadline(pending.deadlineAt) || pending.signal?.aborted === true;
}

function leftError(signal: AbortSignal, mode: OpMode, queued: boolean): Error {
  if (endedByDeadline(signal)) {
    return queued ? new StoreBusyError(EXPIRED_WAITING) : new DeadlineExceededError(READ_LATE);
  }
  const { reason } = signal;
  if (reason instanceof Error) return reason;
  return new Error(mode === 'read' ? READ_ABANDONED : WRITE_ABANDONED);
}

function unstartedError(lane: Lane): Error {
  return new DeadlineExceededError(lane.mode === 'read' ? READ_LATE : WRITE_UNSTARTED);
}

function claimState(pending: Pending): number | undefined {
  return pending.startClaim && Atomics.load(pending.startClaim, 0);
}

function claimUnstarted(pending: Pending): boolean {
  const claim = pending.startClaim;
  if (claim === undefined) return false;
  const { waiting, dropped, expired } = JOB_CLAIM;
  const before = Atomics.compareExchange(claim, 0, waiting, dropped);
  return before === waiting || before === expired;
}

function mayHaveCommitted(lane: Lane, pending: Pending): boolean {
  return lane.commitFlag !== undefined && Atomics.load(lane.commitFlag, 0) === pending.job.id;
}

function endedRunError(lane: Lane, pending: Pending): Error {
  if (lane.mode === 'read') return new DeadlineExceededError(READ_LATE);
  return new DeadlineExceededError(
    mayHaveCommitted(lane, pending) ? WRITE_UNKNOWN : WRITE_NOT_SAVED,
  );
}

function load(lane: Lane): number {
  return lane.queue.length + (lane.running === undefined ? 0 : 1);
}

function upAndBusy(lane: Lane): boolean {
  return lane.worker !== undefined && lane.stopping === undefined && load(lane) > 0;
}

function lateError(lane: Lane, pending: Pending): Error | undefined {
  if (lane.mode === 'read') return new DeadlineExceededError(READ_LATE);
  if (mayHaveCommitted(lane, pending)) return undefined;
  return new DeadlineExceededError(WRITE_NOT_SAVED);
}

class WorkerPool implements SqliteExecutor {
  readonly #hippoRoot: string;
  readonly #busyWaitMs: number;
  // One writer, so writes run in call order and never wait on each other's lock.
  readonly #writer = laneOf('write');
  readonly #readers: readonly [Lane, Lane] = [laneOf('read', true), laneOf('read')];
  // Keyed by thread and not by lane: close() must also wait for a thread its lane already replaced.
  readonly #exits = new Map<Worker, Promise<void>>();
  readonly #answered = new WeakSet<Worker>();
  readonly #queueMax: number;
  readonly #writeGraceMs: number;
  readonly #vectorGraphThreshold: number | undefined;
  readonly #vectorGraphMaxVectors: number | undefined;
  readonly #rules: StoreRules;
  readonly #runtime: StoreRuntime | undefined;
  readonly #globalRoot: string;
  readonly #readOnly: boolean;
  readonly #sealed: boolean;
  readonly #idleStopMs: number | undefined;
  #nextId = 1;
  #closed = false;
  // 'done' once the writer has run the store's open-time setup, which a reader's connection could
  // not write.
  #setup: 'none' | 'running' | 'done' = 'none';
  readonly #setupWaiters: { resolve: () => void; reject: (err: Error) => void }[] = [];

  constructor(hippoRoot: string, opts: ExecutorOptions) {
    this.#globalRoot = globalRootIn('createSqliteExecutor', opts);
    this.#hippoRoot = hippoRoot;
    this.#busyWaitMs = opts.busyWaitMs ?? SERVER_DB_WAIT_MS;
    this.#queueMax = opts.queueMax ?? DEFAULT_QUEUE_MAX;
    this.#writeGraceMs = opts.writeGraceMs ?? DEFAULT_WRITE_GRACE_MS;
    this.#vectorGraphThreshold = opts.vectorGraphThreshold;
    this.#vectorGraphMaxVectors = opts.vectorGraphMaxVectors;
    this.#rules = { strength: opts.strength, fakeNowMs: opts.fakeNowMs };
    this.#runtime = opts.runtime;
    this.#sealed = opts.sealed === true;
    this.#idleStopMs = opts.idleStopMs;
    this.#readOnly = opts.readOnly === true || this.#sealed;
    if (this.#readOnly) this.#setup = 'done';
  }

  call<T>(
    op: string,
    args: readonly unknown[],
    { mode, requestId, deadlineAt, signal }: CallOptions,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const settle = (reply: Reply): void => {
        if (!reply.ok) {
          reject(portError(decodeError(reply.error)));
          return;
        }
        // SAFETY: the worker ran `op` of the synchronous store, whose result is the T the caller's
        // port method declares.
        resolve(reply.value as T);
      };
      const { lane, spare } = this.#laneFor(mode);
      const refusal = this.#refusal(lane, deadlineAt, signal);
      if (refusal !== undefined) {
        reject(refusal);
        return;
      }
      if (spare !== undefined) this.#startSpare(spare);
      const pending: Pending = {
        job: { id: this.#nextId++, op, ...markAllTenants(args), requestId },
        settle,
        fail: reject,
        deadlineAt,
        signal,
        timer: undefined,
        unwatch: undefined,
        answered: false,
        deadlineSeen: false,
        leftEarly: false,
        startClaim: undefined,
      };
      this.#watch(lane, pending);
      lane.queue.push(pending);
      this.#ensureSetup();
      this.#pump(lane);
    });
  }

  #laneFor(mode: OpRoute): LaneChoice {
    if (mode === 'write') return { lane: this.#writer };
    const [pinned, other] = this.#readers;
    if (mode === 'pinned-read') return { lane: pinned };
    if (mode === 'warm-read') {
      const [up, ...more] = this.#readers.filter((lane) => this.#isUp(lane));
      if (up !== undefined && more.length === 0) return { lane: up };
    } else if (pinned.worker === undefined && upAndBusy(other)) {
      if (other.queue.length >= this.#queueMax) return { lane: pinned, spare: pinned };
      return { lane: other, spare: pinned };
    }
    // A tie goes to the reader with no graph, whose turns no graph build ever takes.
    return { lane: load(pinned) < load(other) ? pinned : other };
  }

  #isUp({ worker, stopping }: Lane): boolean {
    return worker !== undefined && stopping === undefined && this.#answered.has(worker);
  }

  #startSpare(lane: Lane): void {
    const worker = requestScopes.exit(() => this.#start(lane));
    lane.worker = worker;
    this.#idle(lane, worker);
  }

  // Ahead of the call that started it, and with no deadline: the writer's own lock wait bounds it.
  #ensureSetup(): void {
    if (this.#setup !== 'none') return;
    this.#setup = 'running';
    const pending: Pending = {
      job: {
        id: this.#nextId++,
        op: STORE_SETUP_OP,
        args: [],
        allTenants: [],
        requestId: undefined,
      },
      settle: (reply) =>
        this.#setupEnded(reply.ok ? undefined : portError(decodeError(reply.error))),
      fail: (err) => this.#setupEnded(err),
      deadlineAt: undefined,
      timer: undefined,
      unwatch: undefined,
      answered: false,
      deadlineSeen: false,
      leftEarly: false,
      startClaim: undefined,
    };
    this.#writer.queue.unshift(pending);
    this.#pump(this.#writer);
  }

  // A failed setup fails the reads that waited for it with its own error, as each read's own open
  // would have, and the next call tries it again.
  #setupEnded(failure: Error | undefined): void {
    this.#setup = failure === undefined ? 'done' : 'none';
    for (const waiter of this.#setupWaiters.splice(0)) {
      if (failure === undefined) waiter.resolve();
      else waiter.reject(failure);
    }
    for (const lane of this.#readers) {
      if (failure !== undefined) {
        for (const waiting of lane.queue.splice(0)) this.#endQueued(lane, waiting, failure);
      }
      this.#pump(lane);
    }
  }

  #refusal(lane: Lane, deadlineAt: number | undefined, signal?: AbortSignal): Error | undefined {
    if (pastDeadline(deadlineAt)) {
      workerCounts.jobsExpired += 1;
      return new StoreBusyError(EXPIRED_WAITING);
    }
    if (this.#closed) return new StoreBusyError(EXECUTOR_CLOSED);
    if (this.#readOnly && lane.mode === 'write') return new Error(READ_ONLY_POOL);
    if (signal?.aborted) return leftError(signal, lane.mode, true);
    if (lane.queue.length >= this.#queueMax) {
      workerCounts.queueRefusals += 1;
      return new StoreBusyError(QUEUE_FULL);
    }
    return undefined;
  }

  #watch(lane: Lane, pending: Pending): void {
    const stops: (() => void)[] = [];
    const { signal, deadlineAt } = pending;
    if (signal !== undefined && !signal.aborted) {
      const left = (): void => this.#abandon(lane, pending, signal);
      signal.addEventListener('abort', left, { once: true });
      stops.push(() => signal.removeEventListener('abort', left));
    }
    if (deadlineAt !== undefined) {
      stops.push(whenClockReaches(deadlineAt, () => this.#expire(lane, pending)));
    }
    pending.unwatch = () => {
      for (const stop of stops) stop();
    };
  }

  #abandon(lane: Lane, pending: Pending, signal: AbortSignal): void {
    if (pending.answered) return;
    if (pastDeadline(pending.deadlineAt)) {
      this.#expire(lane, pending);
      return;
    }
    pending.leftEarly = !endedByDeadline(signal);
    const place = lane.queue.indexOf(pending);
    if (place >= 0) {
      lane.queue.splice(place, 1);
      finish(pending, () => pending.fail(leftError(signal, lane.mode, true)));
      return;
    }
    if (
      lane.mode !== 'read' ||
      lane.running !== pending ||
      lane.worker === undefined ||
      lane.stopping !== undefined
    ) {
      return;
    }
    const dropped = this.#dropUnstarted(lane, lane.worker, pending, () =>
      pending.fail(leftError(signal, lane.mode, false)),
    );
    if (dropped) return;
    const { reason } = signal;
    const why = reason instanceof ClientGoneError ? 'its request ended' : 'its caller aborted it';
    log.info(`the store's read worker stopped '${pending.job.op}' because ${why}`, {
      requestId: pending.job.requestId,
      ...errorClassFields(reason),
    });
    this.#stopReader(lane, lane.worker, pending, leftError(signal, lane.mode, false));
  }

  #dropUnstarted(lane: Lane, worker: Worker, pending: Pending, answer: () => void): boolean {
    if (!claimUnstarted(pending)) return false;
    finish(pending, answer);
    this.#idle(lane, worker);
    if (!this.#closed) this.#pump(lane);
    return true;
  }

  #dropUnstartedAtDeadline(lane: Lane, worker: Worker, pending: Pending): boolean {
    return this.#dropUnstarted(lane, worker, pending, () => {
      this.#seeDeadline(lane, pending, false);
      pending.fail(unstartedError(lane));
    });
  }

  #warnPastDeadline(lane: Lane, pending: Pending): void {
    log.warn(
      `the store's ${lane.mode} worker ran '${pending.job.op}' past its request's deadline`,
      {
        requestId: pending.job.requestId,
      },
    );
  }

  #seeDeadline(lane: Lane, pending: Pending, ran: boolean): boolean {
    if (pending.deadlineSeen) return false;
    pending.deadlineSeen = true;
    if (pending.leftEarly) return true;
    workerCounts.jobsExpired += 1;
    if (ran) this.#warnPastDeadline(lane, pending);
    return true;
  }

  #endQueued(lane: Lane, pending: Pending, otherwise: Error): void {
    finish(pending, () => {
      if (!pastDeadline(pending.deadlineAt)) {
        pending.fail(otherwise);
        return;
      }
      this.#seeDeadline(lane, pending, false);
      pending.fail(new StoreBusyError(EXPIRED_WAITING));
    });
  }

  #endRunning(lane: Lane, pending: Pending, otherwise: Error): void {
    finish(pending, () => {
      if (!pastDeadline(pending.deadlineAt)) {
        pending.fail(otherwise);
        return;
      }
      this.#seeDeadline(lane, pending, true);
      pending.fail(endedRunError(lane, pending));
    });
  }

  #expire(lane: Lane, pending: Pending): void {
    const place = lane.queue.indexOf(pending);
    if (place >= 0) {
      lane.queue.splice(place, 1);
      this.#endQueued(lane, pending, new StoreBusyError(EXPIRED_WAITING));
      return;
    }
    if (pending.answered || lane.running !== pending || lane.worker === undefined) return;
    if (this.#dropUnstartedAtDeadline(lane, lane.worker, pending)) return;
    if (!this.#seeDeadline(lane, pending, true)) return;
    if (lane.mode === 'read') {
      this.#stopReader(lane, lane.worker, pending, new DeadlineExceededError(READ_LATE));
    } else {
      this.#stopWriter(lane, lane.worker, pending);
    }
  }

  #stopReader(lane: Lane, worker: Worker, pending: Pending, err: Error): void {
    finish(pending, () => pending.fail(err));
    terminateLogged(worker);
    if (lane.draining !== undefined) {
      lane.stopping = worker;
      lane.drainNext = true;
      return;
    }
    lane.draining = worker;
    lane.worker = undefined;
    lane.running = undefined;
    workerCounts.workersReplaced += 1;
    if (!this.#closed) this.#pump(lane);
  }

  #promoteStopped(lane: Lane): void {
    const next = lane.stopping;
    if (!lane.drainNext || next === undefined || lane.worker !== next) return;
    lane.drainNext = false;
    lane.stopping = undefined;
    lane.draining = next;
    lane.worker = undefined;
    lane.running = undefined;
    workerCounts.workersReplaced += 1;
    if (!this.#closed) this.#pump(lane);
  }

  // Before its commit flag a stopped write is a known rollback; after it the thread is left to
  // finish, since stopping it could not undo the write.
  #stopWriter(lane: Lane, worker: Worker, pending: Pending): void {
    if (!mayHaveCommitted(lane, pending)) {
      lane.stopping = worker;
      this.terminateWriter();
    }
    // A statement in flight runs to its end even after the stop, so the caller waits for the
    // thread's own word only this long.
    pending.timer = setTimeout(
      () => finish(pending, () => pending.fail(new DeadlineExceededError(WRITE_UNKNOWN))),
      this.#writeGraceMs,
    );
    pending.timer.unref();
  }

  // The thread has exited, so the write lock is free and what the stopped job did is final.
  #replaceStopped(lane: Lane): void {
    const stopped = lane.running;
    lane.stopping = undefined;
    lane.drainNext = false;
    lane.running = undefined;
    if (stopped !== undefined) {
      workerCounts.workersReplaced += 1;
      finish(stopped, () => stopped.fail(endedRunError(lane, stopped)));
    }
    if (!this.#closed) this.#pump(lane);
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const lane of [this.#writer, ...this.#readers]) {
      clearTimeout(lane.idleTimer);
      for (const pending of lane.queue.splice(0)) {
        this.#endQueued(lane, pending, new StoreBusyError(EXECUTOR_CLOSED));
      }
      // An idle thread is unreferenced, and the process must not end before the thread has closed
      // its connection.
      lane.worker?.ref();
      // Read after the reply of a job still running; the thread then closes its connection and
      // ends.
      lane.worker?.postMessage('stop');
    }
    await Promise.all(this.#exits.values());
  }

  liveThreads(): number {
    return this.#exits.size;
  }

  readerUp(): Promise<void> {
    if (this.#readers.some((lane) => this.#isUp(lane))) return Promise.resolve();
    return this.call<void>(THREAD_UP_OP, [], { mode: 'warm-read', requestId: undefined });
  }

  setUp(): Promise<void> {
    if (this.#setup === 'done') return Promise.resolve();
    if (this.#closed) return Promise.reject(new StoreBusyError(EXECUTOR_CLOSED));
    return new Promise<void>((resolve, reject) => {
      this.#setupWaiters.push({ resolve, reject });
      this.#ensureSetup();
    });
  }

  terminateWriter(): void {
    if (this.#writer.worker) terminateLogged(this.#writer.worker);
  }

  #pump(lane: Lane): void {
    if (lane.running !== undefined || lane.stopping !== undefined) return;
    // Setup comes first: a reader sent a job before it would open a store whose setup it cannot
    // write.
    if (lane.mode === 'read' && this.#setup !== 'done') return;
    this.#endUnrunHeads(lane);
    if (lane.queue.length === 0) return;
    // Started by the first call and never at boot, so a server that only answers /health opens no
    // thread. Outside that call's request scope, or the thread's listeners would log every later
    // event under its request id.
    lane.worker ??= requestScopes.exit(() => this.#start(lane));
    const walPages = autoCheckpointPages(getHippoDbPath(this.#hippoRoot), this.#runtime);
    this.#endUnrunHeads(lane);
    const next = lane.queue.shift();
    if (next === undefined) {
      this.#idle(lane, lane.worker);
      return;
    }
    clearTimeout(lane.idleTimer);
    lane.running = next;
    // An idle thread never keeps the process alive; one with a call in flight does.
    lane.worker.ref();
    const startClaim = new SharedArrayBuffer(4);
    next.startClaim = new Int32Array(startClaim);
    const { deadlineAt } = next;
    try {
      lane.worker.postMessage({ ...next.job, walPages, startClaim, deadlineAt } satisfies Job);
    } catch (err) {
      this.#idle(lane, lane.worker);
      this.#endQueued(lane, next, err instanceof Error ? err : new Error(errorMessage(err)));
      this.#pump(lane);
    }
  }

  #endUnrunHeads(lane: Lane): void {
    for (let head = lane.queue[0]; head !== undefined && endsUnrun(head); head = lane.queue[0]) {
      const { signal } = head;
      if (signal?.aborted) this.#abandon(lane, head, signal);
      else this.#expire(lane, head);
    }
  }

  #idle(lane: Lane, worker: Worker): void {
    lane.running = undefined;
    if (!this.#closed) worker.unref();
    const idleStopMs = this.#idleStopMs;
    if (idleStopMs === undefined) return;
    lane.idleTimer = setTimeout(() => this.#stopIdle(lane, worker), idleStopMs);
    lane.idleTimer.unref();
  }

  #stopIdle(lane: Lane, worker: Worker): void {
    const busy = lane.running !== undefined || lane.queue.length > 0;
    if (this.#closed || busy || lane.worker !== worker) return;
    lane.stopping = worker;
    worker.ref();
    worker.postMessage('stop');
  }

  #start(lane: Lane): Worker {
    // A fresh flag per thread: a job id left by the thread before it could match no later job, but
    // a shared buffer would outlive its writer.
    const shared = lane.mode === 'write' ? new SharedArrayBuffer(4) : undefined;
    lane.commitFlag = shared && new Int32Array(shared);
    const init: WorkerInit = {
      hippoRoot: this.#hippoRoot,
      mode: lane.mode,
      busyWaitMs: this.#busyWaitMs,
      rules: this.#rules,
      globalRoot: this.#globalRoot,
      ...(this.#readOnly && { readOnly: true }),
      ...(this.#sealed && { sealed: true }),
      ...(shared && { commitFlag: shared }),
      ...(lane.pinned && {
        pinned: true,
        vectorGraphThreshold: this.#vectorGraphThreshold,
        vectorGraphMaxVectors: this.#vectorGraphMaxVectors,
      }),
    };
    // An explicit execArgv keeps the parent's loaders out of the thread and silences its repeat of
    // the node:sqlite warning.
    const worker = new Worker(WORKER_ENTRY, {
      env: SHARE_ENV,
      execArgv: ['--no-warnings'],
      workerData: init,
    });
    worker.unref();
    worker.on('message', (reply: Reply) => this.#settle(lane, worker, reply));
    worker.on('error', (err) => this.#retire(lane, worker, err));
    const exited = new Promise<void>((resolve) => {
      worker.once('exit', () => {
        this.#exits.delete(worker);
        if (lane.draining === worker) {
          lane.draining = undefined;
          this.#promoteStopped(lane);
        }
        this.#retire(lane, worker);
        resolve();
      });
    });
    this.#exits.set(worker, exited);
    return worker;
  }

  #settle(lane: Lane, worker: Worker, reply: Reply): void {
    this.#answered.add(worker);
    const done = lane.running;
    // A reply for a call that was already rejected with its thread has no caller left.
    if (lane.worker !== worker || done === undefined || done.job.id !== reply.id) return;
    addAuditWriteFailures(reply.auditFailures);
    if (claimState(done) === JOB_CLAIM.expired) {
      finish(done, () => {
        this.#seeDeadline(lane, done, false);
        done.fail(unstartedError(lane));
      });
    } else {
      this.#settleRan(lane, done, reply);
    }
    // A thread being stopped answered first; its lane stays taken until it has exited.
    if (lane.stopping === worker) return;
    this.#idle(lane, worker);
    this.#pump(lane);
  }

  #settleRan(lane: Lane, done: Pending, reply: Reply): void {
    const late = pastDeadline(done.deadlineAt);
    if (late) this.#seeDeadline(lane, done, true);
    const err = late ? lateError(lane, done) : undefined;
    finish(done, () => (err === undefined ? done.settle(reply) : done.fail(err)));
  }

  #retire(lane: Lane, worker: Worker, cause?: Error): void {
    if (lane.worker !== worker) return;
    lane.worker = undefined;
    if (lane.stopping === worker) {
      // Stopped on purpose: the calls still waiting run on the replacement.
      this.#replaceStopped(lane);
      return;
    }
    const { running } = lane;
    const queued = lane.queue.splice(0);
    lane.running = undefined;
    const lost = queued.length + (running === undefined ? 0 : 1);
    if (lost > 0 || cause !== undefined) {
      log.warn(
        `the store's ${lane.mode} worker stopped with ${lost} call(s) ` +
          `unanswered${cause === undefined ? '' : `: ${cause.message}`}`,
        cause === undefined ? undefined : errorFields(cause),
      );
    }
    if (running !== undefined) {
      this.#endRunning(lane, running, new StoreBusyError(WORKER_GONE, { cause }));
    }
    for (const pending of queued) {
      this.#endQueued(lane, pending, new StoreBusyError(WORKER_GONE, { cause }));
    }
  }
}

/** Threads for the hippo.db under `hippoRoot`: one writer and two readers. */
export function createSqliteExecutor(hippoRoot: string, opts: ExecutorOptions): SqliteExecutor {
  return new WorkerPool(hippoRoot, opts);
}
