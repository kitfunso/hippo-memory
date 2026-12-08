import { expect, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { threadClockNow } from '../../src/base/util/request-scope.js';
import type { SqliteExecutor } from '../../src/store/sqlite/runtime/executor.js';
import { createSqliteExecutor } from './env-global-workers.js';
import type { MakeRootOptions } from './make-root.js';
import { hookHealth, isRecallArgs, promptHookServer } from './prompt-hook-server.js';
import { jobStarts, newRoot } from './store-worker-server.js';

const REQUEST_DEADLINE_MS = 10_000;
const RECALL_BUDGET_MS = 20_000;
const CLOCK_PAST_DEADLINE_MS = REQUEST_DEADLINE_MS + 1_000;
const PAST_LEDGER_BUDGET_MS = 200;
const LEDGER_BUDGET_TIMERS = { from: 100, to: 150 };
const DEADLINE_TIMERS = { from: REQUEST_DEADLINE_MS - 2_000, to: REQUEST_DEADLINE_MS };
const NEVER_MS = 600_000;
const QUIET_TURNS = 20;
export const RECALL_ON = { pinnedInject: { promptRecall: true, promptRecallThreshold: 0.1, promptRecallMinShared: 1 } };

export type Event = 'clock' | 'timer' | 'budget' | 'ledger' | 'recall' | 'pins' | 'booking';
type Gate = Extract<Event, 'ledger' | 'recall' | 'pins' | 'booking'>;
const GATES: readonly Gate[] = ['ledger', 'recall', 'pins', 'booking'];
type CallArgs = Parameters<SqliteExecutor['call']>;

function gateOf([op, args, { mode }]: CallArgs): Gate | undefined {
  if (op === 'ledger.recordTurn') return 'booking';
  if (op.startsWith('ledger.') && mode !== 'write') return 'ledger';
  if (op !== 'contextReads.ambientCandidates') return undefined;
  return isRecallArgs(args) ? 'recall' : 'pins';
}

function clockOf() {
  const realNow = performance.now.bind(performance);
  let shift = 0;
  const marks = vi.fn();
  const spy = vi.spyOn(performance, 'now').mockImplementation(() => realNow() + shift);
  return {
    marks,
    passBudget: () => {
      shift += PAST_LEDGER_BUDGET_MS;
    },
    passDeadline: () => {
      shift += CLOCK_PAST_DEADLINE_MS;
      marks();
    },
    restore: () => spy.mockRestore(),
  };
}

function isGate(event: Event): event is Gate {
  return GATES.some((gate) => gate === event);
}

function heldTimers() {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const cleared = new Set<unknown>();
  const held: Array<{ readonly delay: number; readonly handle: NodeJS.Timeout; readonly run: () => void }> = [];
  const clearSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation((handle) => {
    cleared.add(handle);
    realClearTimeout(handle);
  });
  const setSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay = 0) => {
    const inRange = (range: { from: number; to: number }) => delay >= range.from && delay <= range.to;
    if (!inRange(LEDGER_BUDGET_TIMERS) && !inRange(DEADLINE_TIMERS)) return realSetTimeout(callback, delay);
    const handle = realSetTimeout(() => undefined, NEVER_MS);
    held.push({ delay, handle, run: () => callback() });
    return handle;
  });
  return {
    fire: (range: { from: number; to: number }) => {
      const due = held.filter((timer) => timer.delay >= range.from && timer.delay <= range.to);
      for (const timer of due) {
        held.splice(held.indexOf(timer), 1);
        if (cleared.has(timer.handle)) continue;
        realClearTimeout(timer.handle);
        cleared.add(timer.handle);
        timer.run();
      }
    },
    restore: () => {
      setSpy.mockRestore();
      clearSpy.mockRestore();
      for (const timer of held) realClearTimeout(timer.handle);
    },
  };
}

function gatedCalls() {
  const pool: SqliteExecutor = Object.getPrototypeOf(createSqliteExecutor(newRoot('hook-orders-proto')));
  const realCall = pool.call;
  const onPool = <V>(value: V): value is V & SqliteExecutor =>
    value instanceof Object && Object.getPrototypeOf(value) === pool;
  const gates = new Map<Gate, { taken: boolean; released: boolean; resume?: () => void }>(
    GATES.map((gate) => [gate, { taken: false, released: false }]),
  );
  let inFlight = 0;
  let moves = 0;
  let late = 0;
  const held: Gate[] = [];
  const callSpy = vi.spyOn(pool, 'call');
  callSpy.mockImplementation(<T>(...call: CallArgs): Promise<T> => {
    const self = callSpy.mock.contexts[callSpy.mock.contexts.length - 1];
    if (!onPool(self)) throw new Error('expected a store executor receiver');
    const [, , { deadlineAt }] = call;
    const run = (): Promise<T> => {
      inFlight += 1;
      moves += 1;
      const answer = realCall.call<SqliteExecutor, CallArgs, Promise<T>>(self, ...call);
      const settle = (): void => {
        inFlight -= 1;
        moves += 1;
        if (deadlineAt !== undefined && threadClockNow() >= deadlineAt) late += 1;
      };
      answer.then(settle, settle);
      return answer;
    };
    const gate = gateOf(call);
    const state = gate === undefined ? undefined : gates.get(gate);
    if (gate === undefined || state === undefined || state.taken) return run();
    state.taken = true;
    if (state.released) return run();
    held.push(gate);
    moves += 1;
    return new Promise<T>((resolve, reject) => {
      state.resume = () => {
        moves += 1;
        run().then(resolve, reject);
      };
    });
  });
  return {
    release: (gate: Gate) => {
      const state = gates.get(gate);
      if (state === undefined) return;
      state.released = true;
      state.resume?.();
      state.resume = undefined;
    },
    state: () => ({ inFlight, moves, late, held: [...held] }),
    restore: () => callSpy.mockRestore(),
  };
}

async function quiet(state: () => { inFlight: number; moves: number }): Promise<void> {
  let seen = -1;
  for (let still = 0; still < QUIET_TURNS;) {
    await new Promise((resolve) => setImmediate(resolve));
    const { inFlight, moves } = state();
    still = inFlight === 0 && moves === seen ? still + 1 : 0;
    seen = moves;
  }
}

export async function orderRoute(label: string, config: MakeRootOptions['config']) {
  stubOrderEnv('');
  const route = await promptHookServer(label, {
    config: RECALL_ON,
    pin: 'the pin a route order keeps',
    recalled: 'the deploy needs a signed release tag first',
  });
  await route.postPrompt(`${label}-warm`);
  writeFileSync(join(route.root, 'config.json'), JSON.stringify(config));
  await route.postPrompt(`${label}-warm-config`);
  return route;
}

function promptReplies(writeHead: { mock: { contexts: unknown[]; invocationCallOrder: number[] } }): number[] {
  return writeHead.mock.contexts.flatMap((res, at) =>
    res instanceof ServerResponse && res.req.url === '/v1/context/prompt'
      ? [writeHead.mock.invocationCallOrder[at] ?? 0]
      : [],
  );
}

function stubOrderEnv(home: string): void {
  vi.stubEnv('HIPPO_HOME', home);
  vi.stubEnv('HIPPO_V1_RPS', '0');
  vi.stubEnv('HIPPO_PROMPT_RECALL_MS', String(RECALL_BUDGET_MS));
  vi.stubEnv('HIPPO_LOG', 'error');
}

export async function routeOrder(
  route: Awaited<ReturnType<typeof orderRoute>>,
  sessionId: string,
  headers: Record<string, string>,
  order: readonly Event[],
) {
  stubOrderEnv(route.home);
  const before = await hookHealth(route.server);
  vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', String(REQUEST_DEADLINE_MS));
  const calls = gatedCalls();
  const clock = clockOf();
  const timers = heldTimers();
  const writeHead = vi.spyOn(ServerResponse.prototype, 'writeHead');
  let reply: { status: number; body: string };
  let replyAt: number | undefined;
  try {
    const answered = route
      .postPrompt(sessionId, headers)
      .then(async (res) => ({ status: res.status, body: await res.text() }));
    await vi.waitFor(() => expect(calls.state().held.length + promptReplies(writeHead).length).toBeGreaterThan(0));
    await quiet(calls.state);
    for (const event of order) {
      if (event === 'clock') clock.passDeadline();
      if (event === 'timer') timers.fire(DEADLINE_TIMERS);
      if (event === 'budget') {
        clock.passBudget();
        timers.fire(LEDGER_BUDGET_TIMERS);
      }
      if (isGate(event)) calls.release(event);
      await quiet(calls.state);
    }
    reply = await answered;
    await quiet(calls.state);
    [replyAt] = promptReplies(writeHead);
  } finally {
    vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', '0');
    writeHead.mockRestore();
    timers.restore();
    clock.restore();
    calls.restore();
  }
  const clockAt = clock.marks.mock.invocationCallOrder.at(-1);
  const after = await hookHealth(route.server);
  return {
    ...reply,
    passedFirst: clockAt !== undefined && replyAt !== undefined && clockAt < replyAt,
    deadlines: after.handler_deadlines - before.handler_deadlines,
    expired: after.store_jobs_expired - before.store_jobs_expired,
    late: calls.state().late,
    held: calls.state().held,
  };
}

type PromptRoute = Awaited<ReturnType<typeof promptHookServer>>;

function postHeld(route: Pick<PromptRoute, 'postPrompt'>, sessionId: string, headers: Record<string, string>) {
  const jobs = jobStarts();
  const clock = clockOf();
  const timers = heldTimers();
  const answered = route.postPrompt(sessionId, headers).then(async (res) => ({
    status: res.status,
    body: await res.text(),
  }));
  const settled = Promise.allSettled([answered]);
  return {
    answered,
    clock,
    timers,
    started: (op: string) => jobs.started((job) => job.op === op, `the store worker started ${op}`),
    restore: async () => {
      timers.restore();
      clock.restore();
      jobs.restore();
      await settled;
    },
  };
}

export async function startedReadAtDeadline(
  route: Pick<PromptRoute, 'server' | 'postPrompt'> & { readonly release: () => void },
  sessionId: string,
  requestId: string,
  op: string,
) {
  const before = await hookHealth(route.server);
  vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', String(REQUEST_DEADLINE_MS));
  const held = postHeld(route, sessionId, { 'x-claude-hippo-dedupe': 'off', 'x-request-id': requestId });
  let reply: Awaited<typeof held.answered>;
  try {
    await held.started(op);
    held.clock.passDeadline();
    held.timers.fire(DEADLINE_TIMERS);
    reply = await held.answered;
  } finally {
    vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', '0');
    route.release();
    await held.restore();
  }
  return { ...reply, before, after: await hookHealth(route.server) };
}

/** Holds the first store call of `op` until released, so it cannot wait out the store's lock wait first. */
function heldCall(op: string) {
  const pool: SqliteExecutor = Object.getPrototypeOf(createSqliteExecutor(newRoot('hook-orders-proto')));
  const realCall = pool.call;
  const onPool = <V>(value: V): value is V & SqliteExecutor =>
    value instanceof Object && Object.getPrototypeOf(value) === pool;
  let resume: (() => void) | undefined;
  let released = false;
  const callSpy = vi.spyOn(pool, 'call');
  callSpy.mockImplementation(<T>(...call: CallArgs): Promise<T> => {
    const self = callSpy.mock.contexts[callSpy.mock.contexts.length - 1];
    if (!onPool(self)) throw new Error('expected a store executor receiver');
    const run = (): Promise<T> => realCall.call<SqliteExecutor, CallArgs, Promise<T>>(self, ...call);
    if (released || resume !== undefined || call[0] !== op) return run();
    return new Promise<T>((resolve, reject) => {
      resume = () => run().then(resolve, reject);
    });
  });
  return () => {
    released = true;
    callSpy.mockRestore();
    resume?.();
  };
}

export function stalledLedgerRead(
  route: Pick<PromptRoute, 'postPrompt'> & { readonly release: () => void },
  sessionId: string,
  requestId: string,
) {
  vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', '0');
  const releaseNext = heldCall('base.continuity');
  const held = postHeld(route, sessionId, { 'x-request-id': requestId });
  return {
    answered: held.answered,
    started: () => held.started('ledger.lastSent'),
    passBudget: () => {
      held.clock.passBudget();
      held.timers.fire(LEDGER_BUDGET_TIMERS);
    },
    freeStore: () => {
      route.release();
      releaseNext();
    },
    restore: async () => {
      releaseNext();
      await held.restore();
    },
  };
}

/** Stops the stalled ledger read at its budget, then passes the request deadline once `nextOp` has started. */
export async function stalledLedgerReadAtDeadline(
  route: Pick<PromptRoute, 'postPrompt'> & { readonly release: () => void },
  sessionId: string,
  nextOp: string,
) {
  vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', String(REQUEST_DEADLINE_MS));
  const held = postHeld(route, sessionId, {});
  try {
    await held.started('ledger.lastSent');
    held.clock.passBudget();
    held.timers.fire(LEDGER_BUDGET_TIMERS);
    await held.started(nextOp);
    held.clock.passDeadline();
    held.timers.fire(DEADLINE_TIMERS);
    return await held.answered;
  } finally {
    vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', '0');
    route.release();
    await held.restore();
  }
}
