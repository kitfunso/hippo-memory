import { expect, vi } from 'vitest';
import { Worker } from 'node:worker_threads';
import { JOB_CLAIM, type Job } from '../../src/store/sqlite/runtime/worker-ops.js';
import { waitFor } from './wait-for.js';
import { cleanups } from './store-worker-server.js';

const HELD_TIMER_MS = 60_000;
const realNow = performance.now.bind(performance);

export function holdClock(): void {
  vi.spyOn(performance, 'now').mockReturnValue(realNow());
}

export function settled<T>(call: Promise<T>) {
  return call.then(
    (value) => ({ ok: true as const, value }),
    (error: Error) => ({ ok: false as const, error }),
  );
}

export function heldDeadlineTimer<T>(start: () => T) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const cleared = new Set<unknown>();
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation((handle) => {
    cleared.add(handle);
    realClearTimeout(handle);
  });
  const callbacks: Array<() => void> = [];
  const handles: NodeJS.Timeout[] = [];
  const timerSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback) => {
    callbacks.push(() => callback());
    const handle = realSetTimeout(() => undefined, HELD_TIMER_MS);
    handles.push(handle);
    return handle;
  });
  let value: T;
  try {
    value = start();
  } finally {
    timerSpy.mockRestore();
  }
  expect(callbacks).toHaveLength(1);
  const [run] = callbacks;
  const [handle] = handles;
  return {
    value,
    fire(): boolean {
      if (cleared.has(handle)) return false;
      realClearTimeout(handle);
      cleared.add(handle);
      run?.();
      return true;
    },
  };
}

export function heldTimeouts(delayMs: number) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const cleared = new Set<unknown>();
  const held: Array<{ readonly handle: NodeJS.Timeout; readonly run: () => void }> = [];
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation((handle) => {
    cleared.add(handle);
    realClearTimeout(handle);
  });
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay = 0, ...args) => {
    if (delay !== delayMs) return realSetTimeout(callback, delay, ...args);
    const handle = realSetTimeout(() => undefined, delayMs).unref();
    held.push({ handle, run: () => callback(...args) });
    return handle;
  });
  cleanups.push(() => {
    for (const { handle } of held.splice(0)) realClearTimeout(handle);
  });
  const fire = (): void => {
    for (const { handle, run } of held.splice(0)) {
      if (cleared.has(handle)) continue;
      realClearTimeout(handle);
      run();
    }
  };
  const fireUntilSettled = async (work: Promise<unknown>, what: string): Promise<void> => {
    let ended = false;
    const end = (): void => {
      ended = true;
    };
    void work.then(end, end);
    await waitFor(
      () => {
        fire();
        return ended;
      },
      { what },
    );
  };
  return { fire, fireUntilSettled };
}

export function heldPosts(match: (job: Job) => boolean) {
  const held: Array<{ readonly worker: Worker; readonly job: Job }> = [];
  const realPostMessage = Worker.prototype.postMessage;
  const postSpy = vi.spyOn(Worker.prototype, 'postMessage');
  postSpy.mockImplementation((value: Job | 'stop', transferList) => {
    const target = postSpy.mock.contexts[postSpy.mock.contexts.length - 1];
    if (!(target instanceof Worker)) throw new Error('expected Worker receiver');
    if (value !== 'stop' && match(value)) held.push({ worker: target, job: value });
    else realPostMessage.call(target, value, transferList);
  });
  return {
    held,
    heldWorkers: () => new Set(held.map(({ worker }) => worker)).size,
    release: () => {
      postSpy.mockRestore();
      for (const { worker, job } of held.splice(0)) worker.postMessage(job);
    },
  };
}

function onPost(op: string, then: (job: Job) => void): void {
  const realPostMessage = Worker.prototype.postMessage;
  const postSpy = vi.spyOn(Worker.prototype, 'postMessage');
  postSpy.mockImplementation((value: Job | 'stop', transferList) => {
    const target = postSpy.mock.contexts[postSpy.mock.contexts.length - 1];
    if (!(target instanceof Worker)) throw new Error('expected Worker receiver');
    const job = value !== 'stop' && value.op === op ? value : undefined;
    try {
      realPostMessage.call(target, value, transferList);
    } finally {
      if (job) {
        postSpy.mockRestore();
        then(job);
      }
    }
  });
}

export function jobPosted(op: string): Promise<void> {
  return new Promise((resolve) => onPost(op, () => resolve()));
}

export const isStarted = ({ startClaim }: Job): boolean =>
  startClaim === undefined || Atomics.load(new Int32Array(startClaim), 0) === JOB_CLAIM.started;

export function jobStarted(op: string): Promise<void> {
  return new Promise((resolve, reject) =>
    onPost(op, (job) => {
      waitFor(() => isStarted(job), {
        what: `the store worker started '${op}'`,
      }).then(resolve, reject);
    }),
  );
}
