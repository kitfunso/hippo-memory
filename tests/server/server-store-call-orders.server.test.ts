import { createRequire } from 'node:module';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { ClientGoneError, DeadlineExceededError } from '../../src/base/errors/http-errors.js';
import { StoreBusyError } from '../../src/base/ports/store.js';
import { predictionMirror } from '../../src/base/records/prediction.js';
import { log } from '../../src/base/util/log.js';
import { getHippoDbPath, type DatabaseSyncLike } from '../../src/db/index.js';
import { evalNow } from '../../src/infra/eval-switches.js';
import { workerCounts } from '../../src/store/sqlite/runtime/executor-counts.js';
import type { SqliteExecutor } from '../../src/store/sqlite/runtime/executor.js';
import { createSqliteExecutor } from '../_helpers/env-global-workers.js';
import { makeRoot } from '../_helpers/make-root.js';
import { cleanups, holdWholeFile, holdWriteLock, newRoot, onDb, undoAll } from '../_helpers/store-worker-server.js';

// SAFETY: node:sqlite's DatabaseSync is the class db.ts wraps as DatabaseSyncLike.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (path: string) => DatabaseSyncLike;
};

const LONG_WAIT_MS = 60_000;
const DEADLINE_AHEAD_MS = 30_000;
const PAST_DEADLINE = "past its request's deadline";
const READ_OP = 'objects.listObjects';
const READ_ARGS = ['default', 'prediction', { limit: 1 }];
const SAVE_OP = 'objects.saveObject';

type Event = 'deadline' | 'timer' | 'client' | 'commit' | 'reply';
type Answer = 'value' | 'client' | 'busy' | 'late';

interface Case {
  readonly name: string;
  readonly mode: 'read' | 'write';
  readonly queued: boolean;
  readonly events: readonly Event[];
}

const CASES: readonly Case[] = [
  { name: 'a queued read', mode: 'read', queued: true, events: ['deadline', 'timer', 'client', 'reply'] },
  { name: 'a running read', mode: 'read', queued: false, events: ['deadline', 'timer', 'client', 'reply'] },
  { name: 'a queued write', mode: 'write', queued: true, events: ['deadline', 'timer', 'client', 'reply'] },
  {
    name: 'a running write',
    mode: 'write',
    queued: false,
    events: ['deadline', 'timer', 'client', 'commit', 'reply'],
  },
];

afterEach(undoAll);

const writeStores = new Map<string, { readonly root: string; readonly executor: SqliteExecutor }>();
const readRoots = new Map<string, string>();

afterAll(async () => {
  for (const { executor } of writeStores.values()) await executor.close();
});

function storeFor(c: Case) {
  const known = writeStores.get(c.name);
  if (known !== undefined) return known;
  const root = readRoots.get(c.name) ?? makeRoot('store-call-orders');
  const readOnly = c.mode === 'read';
  const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS, writeGraceMs: LONG_WAIT_MS, readOnly });
  if (c.mode === 'write') {
    writeStores.set(c.name, { root, executor });
  } else {
    readRoots.set(c.name, root);
    cleanups.push(() => executor.close());
  }
  return { root, executor };
}

function permutations(events: readonly Event[]): Event[][] {
  if (events.length <= 1) return [[...events]];
  return events.flatMap((first, at) =>
    permutations([...events.slice(0, at), ...events.slice(at + 1)]).map((rest) => [first, ...rest]),
  );
}

function possible(order: readonly Event[]): boolean {
  const before = (a: Event, b: Event) => !order.includes(a) || order.indexOf(a) < order.indexOf(b);
  return before('deadline', 'timer') && before('commit', 'reply');
}

function ordersOf(events: readonly Event[]): Event[][] {
  return permutations(events).filter(possible);
}

function expected(c: Case, order: readonly Event[]) {
  let pastDeadline = false;
  let committed = false;
  for (const event of order) {
    if (event === 'deadline') pastDeadline = true;
    if (event === 'commit') committed = true;
    if (event === 'timer') {
      const answer: Answer = c.queued ? 'busy' : c.mode === 'read' || !committed ? 'late' : 'value';
      return { counted: true, answer };
    }
    if (event === 'client' && (c.queued || c.mode === 'read')) {
      const answer: Answer = !pastDeadline ? 'client' : c.queued ? 'busy' : 'late';
      return { counted: pastDeadline, answer };
    }
    if (event === 'reply') {
      const answer: Answer = pastDeadline && c.mode === 'read' ? 'late' : 'value';
      return { counted: pastDeadline, answer };
    }
  }
  throw new Error(`no event in ${order.join(', ')} answers the call`);
}

function saveArgs(claimText: string) {
  const saved = { classTag: 'release', claimText };
  return [
    'default',
    'prediction',
    { ...saved, mirror: predictionMirror('default', saved, 30, evalNow()), actor: 'test' },
  ];
}

function saved(root: string, claimText: string): boolean {
  return onDb(root, (db) => db.prepare('SELECT 1 FROM predictions WHERE claim_text = ?').get(claimText) !== undefined);
}

function waitUntilSaved(root: string, claimText: string): void {
  const db = new DatabaseSync(getHippoDbPath(root));
  try {
    const query = db.prepare('SELECT 1 FROM predictions WHERE claim_text = ?');
    const until = performance.now() + 10_000;
    while (query.get(claimText) === undefined) {
      if (performance.now() > until) throw new Error(`the write of '${claimText}' never committed`);
    }
  } finally {
    db.close();
  }
}

function shiftableClock() {
  const realNow = Date.now.bind(Date);
  let shift = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + shift);
  return { passDeadline: () => (shift += 2 * DEADLINE_AHEAD_MS) };
}

function heldDeadlineTimer<T>(start: () => T) {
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
    const handle = realSetTimeout(() => undefined, LONG_WAIT_MS);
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

function pastDeadlineWarns() {
  const warns = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
  return () => warns.mock.calls.filter(([message]) => message.includes(PAST_DEADLINE)).length;
}

async function laneHeld(c: Case, root: string, executor: SqliteExecutor) {
  if (c.mode === 'read') {
    const lock = holdWholeFile(root);
    const blocker = c.queued
      ? executor.call(READ_OP, READ_ARGS, { mode: 'pinned-read', requestId: undefined })
      : undefined;
    return { release: lock.release, blocker };
  }
  await executor.call('readiness.ping', [], { mode: 'write', requestId: undefined });
  const lock = holdWriteLock(root);
  const blocker = c.queued
    ? executor.call(SAVE_OP, saveArgs('the write ahead'), { mode: 'write', requestId: undefined })
    : undefined;
  return { release: lock.release, blocker };
}

function settled<T>(call: Promise<T>) {
  return call.then(
    (value) => ({ ok: true as const, value }),
    (error: Error) => ({ ok: false as const, error }),
  );
}

async function runOrder(c: Case, order: readonly Event[]) {
  const { root, executor } = storeFor(c);
  const lane = await laneHeld(c, root, executor);
  const claimText = `order ${order.join(' ')}`;
  const before = workerCounts.jobsExpired;
  const warnCount = pastDeadlineWarns();
  const clock = shiftableClock();
  const client = new AbortController();
  const reason = new ClientGoneError('the client left');
  const timer = heldDeadlineTimer(() =>
    executor.call(c.mode === 'read' ? READ_OP : SAVE_OP, c.mode === 'read' ? READ_ARGS : saveArgs(claimText), {
      mode: c.mode === 'read' ? 'pinned-read' : 'write',
      requestId: undefined,
      deadlineAt: Date.now() + DEADLINE_AHEAD_MS,
      signal: client.signal,
    }),
  );
  const outcome = settled(timer.value);
  let timerRan = false;
  let released = false;
  for (const event of order) {
    if (event === 'deadline') clock.passDeadline();
    if (event === 'timer') timerRan = timer.fire() || timerRan;
    if (event === 'client') client.abort(reason);
    if (event === 'commit') {
      lane.release();
      released = true;
      if (!timerRan) waitUntilSaved(root, claimText);
    }
    if (event === 'reply') {
      if (!released) lane.release();
      await outcome;
    }
  }
  const result = await outcome;
  if (lane.blocker !== undefined) await settled(lane.blocker);
  return {
    result,
    reason,
    expired: workerCounts.jobsExpired - before,
    warns: warnCount(),
    saved: c.mode === 'write' && saved(root, claimText),
  };
}

describe.each(CASES)('$name, in every order of its deadline, timer, client and reply', (c) => {
  it.each(ordersOf(c.events).map((order) => [order.join(' > '), order] as const))(
    '%s counts it once exactly when its deadline passed first, and answers by the late-answer rule',
    async (_name, order) => {
      const want = expected(c, order);
      const got = await runOrder(c, order);
      expect(got.expired).toBe(want.counted ? 1 : 0);
      expect(got.warns).toBeLessThanOrEqual(1);
      if (want.answer === 'value') {
        expect(got.result.ok).toBe(true);
        if (c.mode === 'write') expect(got.saved).toBe(true);
        return;
      }
      expect(got.result.ok).toBe(false);
      const error = got.result.ok ? undefined : got.result.error;
      if (want.answer === 'client') expect(error).toBe(got.reason);
      if (want.answer === 'busy') expect(error).toBeInstanceOf(StoreBusyError);
      if (want.answer === 'late') expect(error).toBeInstanceOf(DeadlineExceededError);
      if (want.answer === 'busy' || (error instanceof Error && error.message.includes('nothing was saved'))) {
        expect(got.saved).toBe(false);
      }
    },
  );
});

describe('a store call refused on arrival', () => {
  it('counts a call whose deadline has passed once, ahead of a full queue or a client that left', async () => {
    const root = newRoot('store-call-orders');
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS, queueMax: 1 });
    cleanups.push(() => executor.close());
    const lane = await laneHeld({ name: 'full', mode: 'write', queued: true, events: [] }, root, executor);
    const queued = settled(executor.call(SAVE_OP, saveArgs('queued'), { mode: 'write', requestId: undefined }));
    const before = workerCounts.jobsExpired;
    const refusals = workerCounts.queueRefusals;
    const gone = new AbortController();
    const reason = new ClientGoneError('the client left');
    gone.abort(reason);
    const late = Date.now() - 1;
    const write = (deadlineAt: number | undefined, signal?: AbortSignal) =>
      settled(executor.call(SAVE_OP, saveArgs('refused'), { mode: 'write', requestId: undefined, deadlineAt, signal }));
    const [full, left, leftEarly] = await Promise.all([
      write(late),
      write(late, gone.signal),
      write(Date.now() + DEADLINE_AHEAD_MS, gone.signal),
    ]);
    expect(full.ok ? undefined : full.error).toBeInstanceOf(StoreBusyError);
    expect(left.ok ? undefined : left.error).toBeInstanceOf(StoreBusyError);
    expect(leftEarly.ok ? undefined : leftEarly.error).toBe(reason);
    expect(workerCounts.jobsExpired - before).toBe(2);
    expect(workerCounts.queueRefusals).toBe(refusals);
    lane.release();
    await lane.blocker;
    expect((await queued).ok).toBe(true);
  });
});
