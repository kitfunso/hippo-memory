// The order table the claude-hook-route-orders files share; each file declares a part, so no file runs past about 20 s.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MakeRootOptions } from './make-root.js';
import { type Event, orderRoute, RECALL_ON, routeOrder } from './hook-route-orders.js';
import { undoAll } from './store-worker-server.js';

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

const DEFAULT_DEDUPE: Mode = { name: 'default dedupe', config: RECALL_ON, headers: {}, orders: ORDERS };

export const SAMPLED_MODES: readonly Mode[] = [
  {
    name: 'pilot holdout on',
    config: { ...RECALL_ON, pilot: { holdoutRateBp: 1 } },
    headers: {},
    orders: EVERY_20TH_ORDER,
  },
  { name: 'dedupe off', config: RECALL_ON, headers: { 'x-claude-hippo-dedupe': 'off' }, orders: EVERY_20TH_ORDER },
];

/** One describe and one server per mode, over the orders of its table that `keep` takes. */
export function describeOrders(modes: readonly Mode[], keep: (order: readonly Event[]) => boolean = () => true): void {
  const parts = modes.map((mode) => ({ ...mode, orders: mode.orders.filter(([, order]) => keep(order)) }));
  describe.each(parts)('POST /v1/context/prompt with $name, in the orders of its events', (mode) => {
    let route: Awaited<ReturnType<typeof orderRoute>>;
    const label = `hook-orders-${mode.name.replaceAll(' ', '-')}`;

    beforeAll(async () => {
      route = await orderRoute(label, mode.config);
    });
    afterAll(undoAll);

    it.each(mode.orders)(
      '%s answers 504 exactly when the clock passed the deadline before the handler answered, and counts each late store call once',
      async (_name, order, n) => {
        const run = await routeOrder(route, `${label}-${n}`, mode.headers, order);
        expect({ status: run.status === 504, deadlines: run.deadlines }).toEqual({
          status: run.passedFirst,
          deadlines: run.passedFirst ? 1 : 0,
        });
        if (run.passedFirst) expect(JSON.parse(run.body)).toMatchObject({ code: 'deadline_exceeded' });
        expect(run.expired).toBe(run.late);
      },
    );
  });
}

const FIRST_EVENTS = { clock: ['clock'], 'budget or ledger': ['budget', 'ledger'], recall: ['recall'] } as const;

/** The default dedupe orders whose first event is the part's; 'the rest' takes every first event no part names, so the parts cover the table. */
export function describeDefaultOrders(part: keyof typeof FIRST_EVENTS | 'the rest'): void {
  const named: readonly Event[] = Object.values(FIRST_EVENTS).flat();
  const first: readonly Event[] = part === 'the rest' ? [] : FIRST_EVENTS[part];
  const startsWithAny = (events: readonly Event[], order: readonly Event[]) => events.some((e) => e === order[0]);
  describeOrders([DEFAULT_DEDUPE], (order) =>
    part === 'the rest' ? !startsWithAny(named, order) : startsWithAny(first, order),
  );
}
