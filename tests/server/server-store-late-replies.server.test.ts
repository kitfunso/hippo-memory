import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { ClientGoneError, DeadlineExceededError } from '../../src/base/errors/http-errors.js';
import { StoreBusyError } from '../../src/base/ports/store.js';
import type { Prediction } from '../../src/base/ports/store/objects.js';
import { predictionMirror } from '../../src/base/records/prediction.js';
import { DeadlineError } from '../../src/base/util/deadline.js';
import { log } from '../../src/base/util/log.js';
import { getHippoDbPath, type DatabaseSyncLike } from '../../src/db/index.js';
import { StoreRuntime } from '../../src/db/store-runtime.js';
import { evalNow } from '../../src/infra/eval-switches.js';
import { workerCounts } from '../../src/store/sqlite/runtime/executor-counts.js';
import type { SqliteExecutor } from '../../src/store/sqlite/runtime/executor.js';
import { threadClockNow } from '../../src/base/util/request-scope.js';
import { JOB_CLAIM } from '../../src/store/sqlite/runtime/worker-ops.js';
import { createSqliteExecutor } from '../_helpers/env-global-workers.js';
import { makeRoot } from '../_helpers/make-root.js';
import { heldDeadlineTimer, heldPosts, settled } from '../_helpers/store-call-holds.js';
import {
  cleanups,
  holdWholeFile,
  holdWriteLock,
  jobStarts,
  lockStoreFile,
  onDb,
  undoAll,
} from '../_helpers/store-worker-server.js';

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

afterEach(undoAll);

const newRoot = (): string => makeRoot('store-late-replies');

function watchPastDeadline() {
  const warns = vi.spyOn(log, 'warn');
  const expired = new Promise<void>((resolve) => {
    warns.mockImplementation((message) => {
      if (message.includes(PAST_DEADLINE)) resolve();
    });
  });
  return {
    expired,
    warnCount: () => warns.mock.calls.filter(([message]) => message.includes(PAST_DEADLINE)).length,
  };
}

function saveArgs(claimText: string) {
  const saved = { classTag: 'release', claimText };
  return [
    'default',
    'prediction',
    { ...saved, mirror: predictionMirror('default', saved, 30, evalNow()), actor: 'test' },
  ];
}

function claims(root: string): string[] {
  return onDb(root, (db) => {
    const rows = db.prepare('SELECT claim_text FROM predictions ORDER BY id').all() as Array<{ claim_text: string }>;
    return rows.map((row) => row.claim_text);
  });
}

function lateOnceStarted<T>(
  executor: SqliteExecutor,
  op: string,
  args: Parameters<SqliteExecutor['call']>[1],
  mode: 'read' | 'write',
) {
  const jobs = jobStarts();
  cleanups.push(jobs.restore);
  const clock = shiftableClock();
  const timer = heldDeadlineTimer(() =>
    executor.call<T>(op, args, { mode, requestId: undefined, deadlineAt: threadClockNow() + DEADLINE_AHEAD_MS }),
  );
  return {
    call: timer.value,
    passDeadline: async () => {
      await jobs.started((job) => job.op === op, `the ${mode} worker started ${op}`);
      clock.passDeadline();
    },
  };
}

describe("a store reply that lands after its request's deadline", () => {
  it('answers a busy reply that lands after its deadline with 504 even when the deadline timer has not run yet', async () => {
    const root = newRoot();
    const executor = createSqliteExecutor(root, { busyWaitMs: 500 });
    cleanups.push(() => executor.close());
    await lockStoreFile(root, executor);
    const before = workerCounts.jobsExpired;
    const { expired, warnCount } = watchPastDeadline();
    const late = lateOnceStarted(executor, READ_OP, READ_ARGS, 'read');
    const outcome = settled(late.call);
    await late.passDeadline();
    const result = await outcome;
    expect(result.ok ? undefined : result.error).toBeInstanceOf(DeadlineExceededError);
    expect(result.ok ? undefined : result.error.message).toContain('did not answer the read');
    await expired;
    expect(workerCounts.jobsExpired).toBe(before + 1);
    expect(warnCount()).toBe(1);
  });

  it('answers a read that succeeds after its deadline with 504 even when the deadline timer has not run yet', async () => {
    const root = newRoot();
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS });
    cleanups.push(() => executor.close());
    const lock = await lockStoreFile(root, executor);
    const before = workerCounts.jobsExpired;
    const { expired, warnCount } = watchPastDeadline();
    const late = lateOnceStarted(executor, READ_OP, READ_ARGS, 'read');
    const outcome = settled(late.call);
    await late.passDeadline();
    lock.release();
    const result = await outcome;
    expect(result.ok ? undefined : result.error).toBeInstanceOf(DeadlineExceededError);
    expect(result.ok ? undefined : result.error.message).toContain('did not answer the read');
    await expired;
    expect(workerCounts.jobsExpired).toBe(before + 1);
    expect(warnCount()).toBe(1);
  });

  it('answers a write that fails after its deadline with 504 nothing saved even when the deadline timer has not run yet', async () => {
    const root = newRoot();
    const executor = createSqliteExecutor(root, { busyWaitMs: 500 });
    cleanups.push(() => executor.close());
    await executor.call('readiness.ping', [], { mode: 'write', requestId: undefined });
    const lock = holdWriteLock(root);
    const before = workerCounts.jobsExpired;
    const { expired, warnCount } = watchPastDeadline();
    const late = lateOnceStarted(executor, SAVE_OP, saveArgs('late write failure'), 'write');
    const outcome = settled(late.call);
    await late.passDeadline();
    const result = await outcome;
    expect(result.ok ? undefined : result.error).toBeInstanceOf(DeadlineExceededError);
    expect(result.ok ? undefined : result.error.message).toContain('nothing was saved');
    await expired;
    lock.release();
    expect(claims(root)).toEqual([]);
    expect(workerCounts.jobsExpired).toBe(before + 1);
    expect(warnCount()).toBe(1);
  });

  it('keeps the reply of a write that commits after its deadline when the deadline timer has not run yet, and counts it once', async () => {
    const root = newRoot();
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS });
    cleanups.push(() => executor.close());
    await executor.call('readiness.ping', [], { mode: 'write', requestId: undefined });
    const lock = holdWriteLock(root);
    const before = workerCounts.jobsExpired;
    const { expired, warnCount } = watchPastDeadline();
    const late = lateOnceStarted<Prediction>(executor, SAVE_OP, saveArgs('late write commit'), 'write');
    const outcome = settled(late.call);
    await late.passDeadline();
    lock.release();
    const result = await outcome;
    expect(result.ok ? result.value : result.error).toMatchObject({ claimText: 'late write commit' });
    await expired;
    expect(claims(root)).toEqual(['late write commit']);
    expect(workerCounts.jobsExpired).toBe(before + 1);
    expect(warnCount()).toBe(1);
  });

  it('answers a write-lane call that succeeds after its deadline without a commit as 504 nothing saved, and counts it once', async () => {
    const root = newRoot();
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS });
    cleanups.push(() => executor.close());
    const lock = await lockStoreFile(root, executor);
    const before = workerCounts.jobsExpired;
    const { expired, warnCount } = watchPastDeadline();
    const late = lateOnceStarted(executor, READ_OP, READ_ARGS, 'write');
    const outcome = settled(late.call);
    await late.passDeadline();
    lock.release();
    const result = await outcome;
    expect(result.ok ? undefined : result.error).toBeInstanceOf(DeadlineExceededError);
    expect(result.ok ? undefined : result.error.message).toContain('nothing was saved');
    await expired;
    expect(workerCounts.jobsExpired).toBe(before + 1);
    expect(warnCount()).toBe(1);
  });
});

type Event = 'deadline' | 'timer' | 'client' | 'commit' | 'reply' | 'stop' | 'lost';
type Answer = 'value' | 'client' | 'busy' | 'late' | 'closed' | 'gone';

interface Expected {
  readonly counted: boolean;
  readonly answer: Answer;
}

interface Case {
  readonly name: string;
  readonly mode: 'read' | 'write';
  readonly queued: boolean;
  readonly leftBy: 'a client gone' | 'a spent budget';
  readonly unstarted?: true;
  readonly events: readonly Event[];
}

const CASES: readonly Case[] = [
  {
    name: 'a queued read',
    mode: 'read',
    queued: true,
    leftBy: 'a spent budget',
    events: ['deadline', 'timer', 'client', 'reply'],
  },
  {
    name: 'a running read',
    mode: 'read',
    queued: false,
    leftBy: 'a client gone',
    events: ['deadline', 'timer', 'client', 'reply'],
  },
  {
    name: 'a running read on a budget',
    mode: 'read',
    queued: false,
    leftBy: 'a spent budget',
    events: ['deadline', 'timer', 'client', 'reply'],
  },
  {
    name: 'an unstarted read on a budget',
    mode: 'read',
    queued: false,
    leftBy: 'a spent budget',
    unstarted: true,
    events: ['deadline', 'timer', 'client', 'reply'],
  },
  {
    name: 'a queued write',
    mode: 'write',
    queued: true,
    leftBy: 'a client gone',
    events: ['deadline', 'timer', 'client', 'reply'],
  },
  {
    name: 'a queued write the store stops',
    mode: 'write',
    queued: true,
    leftBy: 'a spent budget',
    events: ['deadline', 'timer', 'client', 'stop'],
  },
  {
    name: 'a queued write whose worker is lost',
    mode: 'write',
    queued: true,
    leftBy: 'a client gone',
    events: ['deadline', 'timer', 'client', 'lost'],
  },
  {
    name: 'a running write',
    mode: 'write',
    queued: false,
    leftBy: 'a client gone',
    events: ['deadline', 'timer', 'client', 'commit', 'reply'],
  },
  {
    name: 'a running write whose worker is lost',
    mode: 'write',
    queued: false,
    leftBy: 'a spent budget',
    events: ['deadline', 'timer', 'client', 'lost'],
  },
];

const sharedWriters = new Map<string, { readonly root: string; readonly executor: SqliteExecutor }>();
const caseRoots = new Map<string, string>();

afterAll(async () => {
  for (const { executor } of sharedWriters.values()) await executor.close();
});

function storeFor(c: Case) {
  const fresh = c.mode === 'read' || c.events.includes('stop');
  const known = fresh ? undefined : sharedWriters.get(c.name);
  if (known !== undefined) return known;
  const root = caseRoots.get(c.name) ?? newRoot();
  caseRoots.set(c.name, root);
  const readOnly = c.mode === 'read';
  const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS, writeGraceMs: LONG_WAIT_MS, readOnly });
  if (fresh) cleanups.push(() => executor.close());
  else sharedWriters.set(c.name, { root, executor });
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

function expected(c: Case, order: readonly Event[]): Expected {
  let pastDeadline = false;
  let committed = false;
  let leftEarly = false;
  const atDeadline = (): Expected => ({
    counted: !leftEarly,
    answer: c.queued ? 'busy' : c.mode === 'read' || !committed ? 'late' : 'value',
  });
  for (const event of order) {
    if (event === 'deadline') pastDeadline = true;
    if (event === 'commit') committed = true;
    if (event === 'timer') return atDeadline();
    if (event === 'client' && pastDeadline) return atDeadline();
    if (event === 'client' && (c.queued || c.mode === 'read')) {
      if (c.leftBy === 'a client gone') return { counted: false, answer: 'client' };
      return { counted: false, answer: c.queued ? 'busy' : 'late' };
    }
    if (event === 'client') leftEarly = c.leftBy === 'a client gone';
    if (event === 'reply' && c.queued) {
      return pastDeadline ? { counted: true, answer: 'busy' } : { counted: false, answer: 'value' };
    }
    if (event === 'reply') {
      return { counted: pastDeadline && !leftEarly, answer: pastDeadline && c.mode === 'read' ? 'late' : 'value' };
    }
    if (event === 'stop') {
      return pastDeadline ? { counted: true, answer: 'busy' } : { counted: false, answer: 'closed' };
    }
    if (event === 'lost' && !pastDeadline) return { counted: false, answer: 'gone' };
    if (event === 'lost') return { counted: !leftEarly, answer: c.queued ? 'busy' : 'late' };
  }
  throw new Error(`no event in ${order.join(', ')} answers the call`);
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
  const realNow = performance.now.bind(performance);
  let shift = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => realNow() + shift);
  return { passDeadline: () => (shift += 2 * DEADLINE_AHEAD_MS) };
}

function pastDeadlineWarns() {
  const warns = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
  return () => warns.mock.calls.filter(([message]) => message.includes(PAST_DEADLINE)).length;
}

async function laneHeld(c: Pick<Case, 'mode' | 'queued'>, root: string, executor: SqliteExecutor) {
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

function callUnderTest(c: Case, executor: SqliteExecutor, claimText: string, signal: AbortSignal) {
  return executor.call(c.mode === 'read' ? READ_OP : SAVE_OP, c.mode === 'read' ? READ_ARGS : saveArgs(claimText), {
    mode: c.mode === 'read' ? 'pinned-read' : 'write',
    requestId: undefined,
    deadlineAt: threadClockNow() + DEADLINE_AHEAD_MS,
    signal,
  });
}

async function runOrder(c: Case, order: readonly Event[]) {
  const { root, executor } = storeFor(c);
  const lane = await laneHeld(c, root, executor);
  const claimText = `${c.name}: ${order.join(' ')}`;
  const before = workerCounts.jobsExpired;
  const replacedBefore = workerCounts.workersReplaced;
  const jobs = !c.queued && c.unstarted !== true ? jobStarts() : undefined;
  if (jobs !== undefined) cleanups.push(jobs.restore);
  const warnCount = pastDeadlineWarns();
  const clock = shiftableClock();
  const client = new AbortController();
  const reason =
    c.leftBy === 'a client gone' ? new ClientGoneError('the client left') : new DeadlineError(DEADLINE_AHEAD_MS);
  const timer = heldDeadlineTimer(() => callUnderTest(c, executor, claimText, client.signal));
  const outcome = settled(timer.value);
  const op = c.mode === 'read' ? READ_OP : SAVE_OP;
  if (jobs !== undefined) await jobs.started((job) => job.op === op, `the ${c.mode} worker started the call`);
  let passed = false;
  let stoppedAtDeadline = false;
  let released = false;
  let closing: Promise<void> | undefined;
  for (const event of order) {
    if (event === 'deadline') {
      clock.passDeadline();
      passed = true;
    }
    if (event === 'timer') stoppedAtDeadline = timer.fire() || stoppedAtDeadline;
    if (event === 'client') {
      client.abort(reason);
      stoppedAtDeadline ||= passed;
    }
    if (event === 'stop') closing = executor.close();
    if (event === 'lost') {
      executor.terminateWriter();
      if (!released) lane.release();
      released = true;
      await outcome;
    }
    if (event === 'commit') {
      lane.release();
      released = true;
      if (!stoppedAtDeadline) waitUntilSaved(root, claimText);
    }
    if (event === 'reply') {
      if (!released) lane.release();
      released = true;
      await outcome;
    }
  }
  const result = await outcome;
  if (!released) lane.release();
  if (lane.blocker !== undefined) await settled(lane.blocker);
  await closing;
  return {
    result,
    reason,
    expired: workerCounts.jobsExpired - before,
    replaced: workerCounts.workersReplaced - replacedBefore,
    warns: warnCount(),
    saved: c.mode === 'write' && saved(root, claimText),
  };
}

const ANSWER_TEXT = new Map<Answer, string>([
  ['busy', 'so it never ran'],
  ['closed', 'the store is closed'],
  ['gone', 'stopped before it answered'],
]);

describe.each(CASES)('$name, in every order of its events', (c) => {
  it.each(ordersOf(c.events).map((order) => [order.join(' > '), order] as const))(
    '%s counts it once exactly when its deadline passed first, and answers by the late-answer rule',
    async (_name, order) => {
      const want = expected(c, order);
      const got = await runOrder(c, order);
      const answeredBy = order.find((event) => event === 'timer' || event === 'client' || event === 'reply');
      const ran = c.unstarted !== true || answeredBy === 'reply';
      expect(got.expired).toBe(want.counted ? 1 : 0);
      expect(got.warns).toBe(want.counted && !c.queued && ran ? 1 : 0);
      if (c.mode === 'read') {
        const stopsThread = !c.queued && c.unstarted !== true && answeredBy !== 'reply';
        expect(got.replaced).toBe(stopsThread ? 1 : 0);
      }
      if (want.answer === 'value') {
        expect(got.result.ok).toBe(true);
        if (c.mode === 'write') expect(got.saved).toBe(true);
        return;
      }
      expect(got.result.ok).toBe(false);
      const error = got.result.ok ? undefined : got.result.error;
      if (want.answer === 'client') expect(error).toBe(got.reason);
      if (want.answer === 'late') expect(error).toBeInstanceOf(DeadlineExceededError);
      const text = ANSWER_TEXT.get(want.answer);
      if (text !== undefined) {
        expect(error).toBeInstanceOf(StoreBusyError);
        expect(error?.message).toContain(text);
      }
      const nothingSaved =
        want.answer === 'busy' || want.answer === 'closed' || error?.message.includes('nothing was saved');
      if (nothingSaved) expect(got.saved).toBe(false);
    },
  );
});

describe('a store call refused on arrival', () => {
  it('counts a call whose deadline has passed once, ahead of a full queue or a client that left', async () => {
    const root = newRoot();
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS, queueMax: 1 });
    cleanups.push(() => executor.close());
    const lane = await laneHeld({ mode: 'write', queued: true }, root, executor);
    const queued = settled(executor.call(SAVE_OP, saveArgs('queued'), { mode: 'write', requestId: undefined }));
    const before = workerCounts.jobsExpired;
    const refusals = workerCounts.queueRefusals;
    const gone = new AbortController();
    const reason = new ClientGoneError('the client left');
    gone.abort(reason);
    const spent = new AbortController();
    spent.abort(new DeadlineError(DEADLINE_AHEAD_MS));
    const late = threadClockNow() - 1;
    const ahead = threadClockNow() + DEADLINE_AHEAD_MS;
    const write = (deadlineAt: number | undefined, signal?: AbortSignal) =>
      settled(executor.call(SAVE_OP, saveArgs('refused'), { mode: 'write', requestId: undefined, deadlineAt, signal }));
    const [full, left, leftEarly, budgetEarly] = await Promise.all([
      write(late),
      write(late, gone.signal),
      write(ahead, gone.signal),
      write(ahead, spent.signal),
    ]);
    expect(full.ok ? undefined : full.error).toBeInstanceOf(StoreBusyError);
    expect(left.ok ? undefined : left.error).toBeInstanceOf(StoreBusyError);
    expect(leftEarly.ok ? undefined : leftEarly.error).toBe(reason);
    expect(budgetEarly.ok ? undefined : budgetEarly.error).toBeInstanceOf(StoreBusyError);
    expect(workerCounts.jobsExpired - before).toBe(2);
    expect(workerCounts.queueRefusals).toBe(refusals);
    lane.release();
    await lane.blocker;
    expect((await queued).ok).toBe(true);
  });

  it('counts an expired call to a closed executor and an expired write to a read-only executor once each, as calls that never ran', async () => {
    const closed = createSqliteExecutor(newRoot(), { busyWaitMs: LONG_WAIT_MS });
    await closed.close();
    const readOnly = createSqliteExecutor(newRoot(), { busyWaitMs: LONG_WAIT_MS, readOnly: true });
    cleanups.push(() => readOnly.close());
    const before = workerCounts.jobsExpired;
    const late = threadClockNow() - 1;
    const results = await Promise.all([
      settled(closed.call(READ_OP, READ_ARGS, { mode: 'read', requestId: undefined, deadlineAt: late })),
      settled(readOnly.call(SAVE_OP, saveArgs('read-only'), { mode: 'write', requestId: undefined, deadlineAt: late })),
    ]);
    const answers = results.map((result) => (result.ok ? undefined : [result.error.constructor, result.error.message]));
    expect(answers).toEqual(Array(2).fill([StoreBusyError, expect.stringContaining('so it never ran')]));
    expect(workerCounts.jobsExpired - before).toBe(2);
  });

  it('counts a call whose deadline passes while it is sent and whose send fails once, as a call that never ran, and keeps the thread', async () => {
    const root = newRoot();
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS });
    cleanups.push(() => executor.close());
    await executor.call('readiness.ping', [], { mode: 'write', requestId: undefined });
    const before = workerCounts.jobsExpired;
    const clock = shiftableClock();
    const send = vi.spyOn(Worker.prototype, 'postMessage').mockImplementationOnce(() => {
      clock.passDeadline();
      throw new DOMException('the job could not be cloned', 'DataCloneError');
    });
    const result = await settled(
      executor.call(SAVE_OP, saveArgs('never sent'), {
        mode: 'write',
        requestId: undefined,
        deadlineAt: threadClockNow() + DEADLINE_AHEAD_MS,
      }),
    );
    send.mockRestore();
    expect(result.ok ? undefined : [result.error.constructor, result.error.message]).toEqual([
      StoreBusyError,
      expect.stringContaining('so it never ran'),
    ]);
    expect(workerCounts.jobsExpired - before).toBe(1);
    expect(
      await settled(executor.call(SAVE_OP, saveArgs('sent next'), { mode: 'write', requestId: undefined })),
    ).toMatchObject({ ok: true });
    expect(claims(root)).toEqual(['sent next']);
    expect(executor.liveThreads()).toBe(1);
  });
});

describe('a write the worker has not started when its deadline timer runs', () => {
  it('is dropped unrun, answered 504 nothing saved, counted once with no warning, and the thread is kept', async () => {
    const root = newRoot();
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS, writeGraceMs: LONG_WAIT_MS });
    cleanups.push(() => executor.close());
    await executor.call('readiness.ping', [], { mode: 'write', requestId: undefined });
    const before = workerCounts.jobsExpired;
    const replaced = workerCounts.workersReplaced;
    const warnCount = pastDeadlineWarns();
    const unsent = heldPosts((job) => job.op === SAVE_OP);
    const clock = shiftableClock();
    const timer = heldDeadlineTimer(() =>
      executor.call(SAVE_OP, saveArgs('dropped unsent'), {
        mode: 'write',
        requestId: undefined,
        deadlineAt: threadClockNow() + DEADLINE_AHEAD_MS,
      }),
    );
    const outcome = settled(timer.value);
    clock.passDeadline();
    expect(timer.fire()).toBe(true);
    const result = await outcome;
    const claimsHeld = unsent.held.map(({ job }) => job.startClaim && Atomics.load(new Int32Array(job.startClaim), 0));
    unsent.release();
    expect(result.ok ? undefined : [result.error.constructor, result.error.message]).toEqual([
      DeadlineExceededError,
      expect.stringContaining('nothing was saved'),
    ]);
    expect(claimsHeld).toEqual([JOB_CLAIM.dropped]);
    expect(workerCounts.jobsExpired - before).toBe(1);
    expect(workerCounts.workersReplaced).toBe(replaced);
    expect(warnCount()).toBe(0);
    const next = await settled(executor.call(SAVE_OP, saveArgs('sent next'), { mode: 'write', requestId: undefined }));
    expect(next.ok).toBe(true);
    expect(claims(root)).toEqual(['sent next']);
    expect(executor.liveThreads()).toBe(1);
  });
});

describe('a write whose deadline passes after it is sent and before the worker starts it', () => {
  it('is refused unrun by a cold worker, answered 504 nothing saved, counted once, and the thread is kept', async () => {
    const root = newRoot();
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS, writeGraceMs: LONG_WAIT_MS });
    cleanups.push(() => executor.close());
    await executor.call('readiness.ping', [], { mode: 'write', requestId: undefined });
    executor.terminateWriter();
    while (executor.liveThreads() > 0) await new Promise((resolve) => setImmediate(resolve));
    const before = workerCounts.jobsExpired;
    const replaced = workerCounts.workersReplaced;
    const warnCount = pastDeadlineWarns();
    const jobs = jobStarts();
    cleanups.push(jobs.restore);
    const realNow = performance.now.bind(performance);
    vi.spyOn(performance, 'now').mockReturnValue(realNow());
    const deadlineAt = threadClockNow() + 1;
    const outcome = settled(
      executor.call(SAVE_OP, saveArgs('sent late'), { mode: 'write', requestId: undefined, deadlineAt }),
    );
    const [sent] = jobs.posted.filter((job) => job.op === SAVE_OP);
    if (sent?.startClaim === undefined || sent.deadlineAt === undefined) {
      throw new Error('the write was not sent with a claim and a deadline');
    }
    const sentDeadline = sent.deadlineAt;
    while (performance.timeOrigin + realNow() <= sentDeadline);
    expect(Atomics.load(new Int32Array(sent.startClaim), 0)).toBe(JOB_CLAIM.waiting);
    const result = await outcome;
    expect(result.ok ? undefined : [result.error.constructor, result.error.message]).toEqual([
      DeadlineExceededError,
      expect.stringContaining('nothing was saved'),
    ]);
    expect(Atomics.load(new Int32Array(sent.startClaim), 0)).toBe(JOB_CLAIM.expired);
    expect(workerCounts.jobsExpired - before).toBe(1);
    expect(workerCounts.workersReplaced).toBe(replaced);
    expect(warnCount()).toBe(0);
    expect(executor.liveThreads()).toBe(1);
    expect(claims(root)).toEqual([]);
  });
});

describe('a client that leaves with one read running and one read queued', () => {
  it('stops the running read once and never sends the queued read to a new worker', async () => {
    const root = newRoot();
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS });
    cleanups.push(() => executor.close());
    const lock = await lockStoreFile(root, executor);
    const replaced = workerCounts.workersReplaced;
    const infos = vi.spyOn(log, 'info').mockImplementation(() => undefined);
    const client = new AbortController();
    const read = () =>
      settled(executor.call(READ_OP, READ_ARGS, { mode: 'pinned-read', requestId: undefined, signal: client.signal }));
    const jobs = jobStarts();
    cleanups.push(jobs.restore);
    const running = read();
    const queued = read();
    expect(executor.liveThreads()).toBe(1);
    await jobs.started((job) => job.op === READ_OP, 'the reader thread started the running read');
    const reason = new ClientGoneError('the client left');
    client.abort(reason);
    const [first, second] = await Promise.all([running, queued]);
    lock.release();
    expect(first.ok ? undefined : first.error).toBe(reason);
    expect(second.ok ? undefined : second.error).toBe(reason);
    expect(jobs.posted.filter((job) => job.op === READ_OP)).toHaveLength(1);
    expect(workerCounts.workersReplaced - replaced).toBe(1);
    expect(infos.mock.calls.filter(([message]) => message.includes('because its request ended'))).toHaveLength(1);
  });
});

class SpentBudget extends Error {}

describe('a budget that stops a read the thread has started', () => {
  it('logs that its caller aborted the read, with the reason class, and not that its request ended', async () => {
    const root = newRoot();
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS });
    cleanups.push(() => executor.close());
    const lock = await lockStoreFile(root, executor);
    const infos = vi.spyOn(log, 'info').mockImplementation(() => undefined);
    const budget = new AbortController();
    const jobs = jobStarts();
    cleanups.push(jobs.restore);
    const read = settled(
      executor.call(READ_OP, READ_ARGS, { mode: 'pinned-read', requestId: undefined, signal: budget.signal }),
    );
    await jobs.started((job) => job.op === READ_OP, 'the reader thread started the read');
    const reason = new SpentBudget('the budget ran out');
    budget.abort(reason);
    const result = await read;
    lock.release();
    expect(result.ok ? undefined : result.error).toBe(reason);
    const stopped = infos.mock.calls.filter(([message]) => message.includes('read worker stopped'));
    expect(stopped).toHaveLength(1);
    const [[message, fields]] = stopped;
    expect(message).toContain('because its caller aborted it');
    expect(message).not.toContain('its request ended');
    expect(fields).toMatchObject({ errorClass: 'SpentBudget' });
  });
});

describe('a read dropped unstarted while the executor closes', () => {
  it('leaves the thread referenced, so the process waits for it to close its connection', async () => {
    const root = newRoot();
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS, readOnly: true });
    const refs = vi.spyOn(Worker.prototype, 'ref');
    const unrefs = vi.spyOn(Worker.prototype, 'unref');
    const infos = vi.spyOn(log, 'info').mockImplementation(() => undefined);
    const client = new AbortController();
    const read = settled(
      executor.call(READ_OP, READ_ARGS, { mode: 'pinned-read', requestId: undefined, signal: client.signal }),
    );
    const closing = executor.close();
    const reason = new ClientGoneError('the client left');
    client.abort(reason);
    const result = await read;
    await closing;
    expect(result.ok ? undefined : result.error).toBe(reason);
    expect(infos.mock.calls.filter(([message]) => message.includes('read worker stopped'))).toEqual([]);
    expect(Math.max(...refs.mock.invocationCallOrder)).toBeGreaterThan(Math.max(...unrefs.mock.invocationCallOrder));
  });
});

describe('a deadline timer that fires before the clock reaches the deadline', () => {
  it('waits for the clock, so a queued write is still dropped unrun once its deadline passes', async () => {
    const c = CASES.find((each) => each.name === 'a queued write');
    if (c === undefined) throw new Error('the queued write case is missing');
    const { root, executor } = storeFor(c);
    const lane = await laneHeld(c, root, executor);
    const before = workerCounts.jobsExpired;
    const clock = shiftableClock();
    const timer = heldDeadlineTimer(() => callUnderTest(c, executor, 'early timer', new AbortController().signal));
    const outcome = settled(timer.value);
    let answered = false;
    void outcome.then(() => {
      answered = true;
    });
    expect(timer.fire()).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(answered).toBe(false);
    expect(workerCounts.jobsExpired).toBe(before);
    clock.passDeadline();
    lane.release();
    const result = await outcome;
    await settled(lane.blocker ?? Promise.resolve());
    expect(result.ok ? undefined : result.error).toBeInstanceOf(StoreBusyError);
    expect(workerCounts.jobsExpired - before).toBe(1);
    expect(saved(root, 'early timer')).toBe(false);
  });
});

describe('a deadline that passes while the executor gets a queued call ready to send', () => {
  it('drops the write unrun when its deadline passes before the worker gets it', async () => {
    const root = newRoot();
    const runtime = new StoreRuntime();
    const executor = createSqliteExecutor(root, { busyWaitMs: LONG_WAIT_MS, writeGraceMs: LONG_WAIT_MS, runtime });
    cleanups.push(() => executor.close());
    await executor.call('readiness.ping', [], { mode: 'write', requestId: undefined });
    const before = workerCounts.jobsExpired;
    const deadlineAt = threadClockNow() + DEADLINE_AHEAD_MS;
    const clock = shiftableClock();
    const real = runtime.checkpointsInBackground.bind(runtime);
    vi.spyOn(runtime, 'checkpointsInBackground').mockImplementationOnce((key) => {
      clock.passDeadline();
      return real(key);
    });
    const result = await settled(
      executor.call(SAVE_OP, saveArgs('late while sent'), { mode: 'write', requestId: undefined, deadlineAt }),
    );
    expect(result.ok ? undefined : result.error).toBeInstanceOf(StoreBusyError);
    expect(workerCounts.jobsExpired - before).toBe(1);
    expect(saved(root, 'late while sent')).toBe(false);
  });
});
