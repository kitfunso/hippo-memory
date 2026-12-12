// The executor's record of each thread and of each call waiting for one.
import type { Worker } from 'node:worker_threads';
import type { Job, OpMode, Reply } from './worker-ops.js';

export interface Pending {
  readonly job: Omit<Job, 'walPages'>;
  readonly settle: (reply: Reply) => void;
  readonly fail: (err: Error) => void;
  readonly deadlineAt: number | undefined;
  readonly signal?: AbortSignal | undefined;
  /** A 'warm-read', which only a thread that has said it is up may run. */
  readonly warm?: boolean;
  timer: NodeJS.Timeout | undefined;
  unwatch: (() => void) | undefined;
  /** Set once the caller has its answer, so nothing that happens to the job later reaches it. */
  answered: boolean;
  deadlineSeen: boolean;
  leftEarly: boolean;
  startClaim: Int32Array | undefined;
}

/** One thread and the calls waiting for it; at most one job is on the thread at a time. */
export interface Lane {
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

export interface LaneChoice {
  readonly lane: Lane;
  readonly spare?: Lane;
}
