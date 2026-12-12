import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MakeRootOptions } from '../_helpers/make-root.js';
import { type Event, orderRoute, RECALL_ON, routeOrder } from '../_helpers/hook-route-orders.js';
import { undoAll } from '../_helpers/store-worker-server.js';

const EVENTS: readonly Event[] = ['clock', 'timer', 'budget', 'ledger', 'recall', 'pins'];

function permutations(events: readonly Event[]): Event[][] {
  if (events.length <= 1) return [[...events]];
  return events.flatMap((first, at) =>
    permutations([...events.slice(0, at), ...events.slice(at + 1)]).map((rest) => [first, ...rest]),
  );
}

function withBooking(order: readonly Event[]): Event[][] {
  const firstCall = Math.max(order.indexOf('pins'), order.indexOf('recall')) + 1;
  return Array.from({ length: order.length - firstCall + 1 }, (_, at) => [
    ...order.slice(0, firstCall + at),
    'booking',
    ...order.slice(firstCall + at),
  ]);
}

const ORDERS = permutations(EVENTS)
  .filter((order) => order.indexOf('clock') < order.indexOf('timer'))
  .flatMap(withBooking)
  .map((order, n) => [order.join(' > '), order, n] as const);

const EVERY_20TH_ORDER = ORDERS.filter(([, , n]) => n % 20 === 0);

interface Mode {
  readonly name: string;
  readonly config: MakeRootOptions['config'];
  readonly headers: Record<string, string>;
  readonly orders: typeof ORDERS;
}

const MODES: readonly Mode[] = [
  { name: 'default dedupe', config: RECALL_ON, headers: {}, orders: ORDERS },
  {
    name: 'pilot holdout on',
    config: { ...RECALL_ON, pilot: { holdoutRateBp: 1 } },
    headers: {},
    orders: EVERY_20TH_ORDER,
  },
  { name: 'dedupe off', config: RECALL_ON, headers: { 'x-claude-hippo-dedupe': 'off' }, orders: EVERY_20TH_ORDER },
];

describe.each(MODES)('POST /v1/context/prompt with $name, in the orders of its events', (mode) => {
  let route: Awaited<ReturnType<typeof orderRoute>>;
  const label = `hook-orders-${mode.name.replaceAll(' ', '-')}`;

  beforeAll(async () => {
    route = await orderRoute(label, mode.config);
  });
  afterAll(undoAll);

  it.each(mode.orders)(
    '%s answers 504 exactly when the clock passed the deadline before the handler answered, counts each late store call once, and books each turn it answers 200',
    async (_name, order, n) => {
      const run = await routeOrder(route, `${label}-${n}`, mode.headers, order);
      expect({ status: run.status === 504, deadlines: run.deadlines }).toEqual({
        status: run.passedFirst,
        deadlines: run.passedFirst ? 1 : 0,
      });
      if (run.passedFirst) expect(JSON.parse(run.body)).toMatchObject({ code: 'deadline_exceeded' });
      expect(run.expired).toBe(run.late);
      if (run.status === 200) expect(run.reached).toContain('booking');
    },
  );
});
