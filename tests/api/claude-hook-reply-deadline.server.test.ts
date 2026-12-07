import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { log } from '../../src/base/util/log.js';
import { SerialQueues } from '../../src/base/util/serial-queue.js';
import { orderRoute, RECALL_ON, routeOrder } from '../_helpers/hook-route-orders.js';
import { hookHealth } from '../_helpers/prompt-hook-server.js';
import { undoAll } from '../_helpers/store-worker-server.js';

const REQUEST_DEADLINE_MS = 10_000;
const PAST_DEADLINE_MS = REQUEST_DEADLINE_MS + 1_000;
const DEDUPE_OFF = { 'x-claude-hippo-dedupe': 'off' };
const STALLED_SESSION = 'stalled-after-store';

function clockStallsAfterSessionTurn() {
  const realNow = performance.now.bind(performance);
  let shift = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => realNow() + shift);
  const realRun = SerialQueues.prototype.run;
  vi.spyOn(SerialQueues.prototype, 'run').mockImplementation(async function <T>(
    this: SerialQueues<string>,
    key: string,
    job: () => Promise<T>,
  ): Promise<T> {
    const value = await realRun.call<SerialQueues<string>, [string, () => Promise<T>], Promise<T>>(this, key, job);
    if (key.endsWith(`\0${STALLED_SESSION}`)) shift += PAST_DEADLINE_MS;
    return value;
  });
}

async function promptWithStalledClock(postPrompt: Awaited<ReturnType<typeof orderRoute>>['postPrompt']) {
  vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', String(REQUEST_DEADLINE_MS));
  try {
    clockStallsAfterSessionTurn();
    const res = await postPrompt(STALLED_SESSION, DEDUPE_OFF);
    return { status: res.status, body: await res.text() };
  } finally {
    vi.restoreAllMocks();
    vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', '0');
  }
}

describe('POST /v1/context/prompt at its request deadline', () => {
  let route: Awaited<ReturnType<typeof orderRoute>>;

  beforeAll(async () => {
    route = await orderRoute('hook-reply-deadline', RECALL_ON);
  });
  afterAll(undoAll);

  it('never answers 200 after the request deadline while a ledger booking is held, and never logs the expiry as a failed ledger write', async () => {
    const warns = vi.spyOn(log, 'warn');
    const run = await routeOrder(route, 'held-booking', DEDUPE_OFF, ['recall', 'pins', 'clock', 'timer', 'booking']);
    const ledgerFailures = warns.mock.calls.filter(([message]) => message.startsWith('delivery ledger write failed'));
    warns.mockRestore();
    expect(run.held).toContain('booking');
    expect({ status: run.status, deadlines: run.deadlines, ledgerFailures }).toEqual({
      status: 504,
      deadlines: 1,
      ledgerFailures: [],
    });
    expect(JSON.parse(run.body)).toMatchObject({ code: 'deadline_exceeded' });
  });

  it('never answers 200 after the request deadline when the clock passes it after the last store answer', async () => {
    const before = await hookHealth(route.server);
    const reply = await promptWithStalledClock(route.postPrompt);
    const after = await hookHealth(route.server);
    expect({ status: reply.status, deadlines: after.handler_deadlines - before.handler_deadlines }).toEqual({
      status: 504,
      deadlines: 1,
    });
    expect(JSON.parse(reply.body)).toMatchObject({ code: 'deadline_exceeded' });
  });
});
