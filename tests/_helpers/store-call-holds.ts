import { expect, vi } from 'vitest';
import { Worker } from 'node:worker_threads';
import { JOB_CLAIM, type Job } from '../../src/store/sqlite/runtime/worker-ops.js';
import { waitFor } from './wait-for.js';

const HELD_TIMER_MS = 60_000;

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
  const held: Array<() => void> = [];
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay = 0) => {
    if (delay !== delayMs) return realSetTimeout(callback, delay);
    held.push(() => callback());
    return realSetTimeout(() => undefined, delayMs);
  });
  return {
    fire: () => {
      for (const run of held.splice(0)) run();
    },
  };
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

export function jobStarted(op: string): Promise<void> {
  return new Promise((resolve, reject) =>
    onPost(op, ({ startClaim }) => {
      waitFor(() => startClaim === undefined || Atomics.load(new Int32Array(startClaim), 0) === JOB_CLAIM.started, {
        what: `the store worker started '${op}'`,
      }).then(resolve, reject);
    }),
  );
}
