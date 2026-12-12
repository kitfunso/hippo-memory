import type { TimedLedger } from '../../api/ledger-db.js';
import { ReaderNotUpError } from '../../base/ports/store.js';
import type { Ledger } from '../../base/ports/store/ledger.js';
import type { PilotArm } from '../../base/session/pilot-arm.js';
import { ClientGoneError, requestExpiry } from '../../base/errors/http-errors.js';
import { whenClockReaches } from '../../base/util/deadline.js';
import { errorClassFields, errorFields, errorMessage, log } from '../../base/util/log.js';
import { clockPassed, threadClockNow, type RequestLimits } from '../../base/util/request-scope.js';
import type { DetachedWork } from '../../domain/search/detached-work.js';

const LEDGER_BUDGET_MS = 150;

class LedgerBudgetSpent extends Error {
  constructor(what: string) {
    super(`the ledger ${what} ran past its ${LEDGER_BUDGET_MS} ms budget`);
    this.name = 'LedgerBudgetSpent';
  }
}

function logStopped<E>(err: E, what: string): void {
  if (err instanceof ClientGoneError) {
    log.trail(
      `prompt hook ledger ${what} stopped: its client closed the connection`,
      errorClassFields(err),
    );
  } else if (err instanceof LedgerBudgetSpent) {
    log.trail(`prompt hook ledger ${what} stopped: it ran past its budget`, errorClassFields(err));
  } else {
    log.warn(`prompt hook ledger ${what} failed: ${errorMessage(err)}`, errorFields(err));
  }
}

type Budgeted<T> =
  | { readonly inTime: true; readonly value: T }
  | { readonly inTime: false; readonly cause?: unknown };

interface Budget<T> {
  readonly fallback: T;
  readonly what: string;
  readonly detached: DetachedWork;
  readonly request: RequestLimits;
}

function within<T>(
  run: (budget: AbortSignal) => Promise<T>,
  { fallback, what, detached, request }: Budget<T>,
): Promise<T> {
  const budget = new AbortController();
  const budgetAt = threadClockNow() + LEDGER_BUDGET_MS;
  const spend = (): LedgerBudgetSpent => {
    const spent = new LedgerBudgetSpent(what);
    if (!budget.signal.aborted) budget.abort(spent);
    return spent;
  };
  const read = run(budget.signal).then(
    (value): Budgeted<T> => {
      if (!clockPassed(budgetAt)) return { inTime: true, value };
      logStopped(spend(), what);
      return { inTime: false };
    },
    <E>(cause: E): Budgeted<T> => {
      logStopped(cause, what);
      return { inTime: false, cause };
    },
  );
  detached.detach(read);
  let stopTimer = (): void => {};
  const timer = new Promise<Budgeted<T>>((resolve) => {
    stopTimer = whenClockReaches(budgetAt, () => {
      spend();
      resolve({ inTime: false });
    });
  });
  return Promise.race([read, timer])
    .then((outcome) => {
      if (outcome.inTime) return outcome.value;
      const expired = requestExpiry(request, outcome.cause);
      if (expired !== undefined) throw expired;
      return fallback;
    })
    .finally(stopTimer);
}

export interface HookLedgers {
  readonly books: Ledger;
  readonly reads: (budget: AbortSignal) => Ledger;
  readonly readerUp?: () => Promise<void>;
  readonly request?: RequestLimits;
}

const UNREAD_ARM: PilotArm = 'holdout';

// A read the store refused for want of a reader thread that is up never ran.
const NOT_RUN = Symbol('arm read not run');

async function storedArm(
  ledgers: HookLedgers,
  args: Parameters<Ledger['pilotArm']>,
  budget: Omit<Budget<undefined>, 'fallback' | 'what'>,
): Promise<PilotArm | undefined> {
  const { reads, readerUp } = ledgers;
  const [tenantId, sessionId, rateBp, opts] = args;
  const read = (signal: AbortSignal): Promise<PilotArm | typeof NOT_RUN | undefined> =>
    reads(signal)
      .pilotArm(tenantId, sessionId, rateBp, { ...opts, write: false })
      .catch(<E>(err: E) => {
        if (err instanceof ReaderNotUpError && readerUp !== undefined) return NOT_RUN;
        throw err;
      });
  await readerUp?.();
  const arm = await within(read, { ...budget, fallback: undefined, what: 'arm read' });
  return arm === NOT_RUN ? storedArm(ledgers, args, budget) : arm;
}

export function budgetedLedger(
  ledgers: HookLedgers,
  detached: DetachedWork,
  readOnly: boolean,
): TimedLedger {
  const { books, reads, request = {} } = ledgers;
  const bounds = { detached, request };
  const bookings: Promise<boolean>[] = [];
  const lastSentInTime: TimedLedger['lastSentInTime'] = (tenantId, sessionId, surface) =>
    within((budget) => reads(budget).lastSent(tenantId, sessionId, surface), {
      ...bounds,
      fallback: undefined,
      what: 'read',
    });
  return {
    recordTurn: (turn) => {
      const booking = books.recordTurnSaved?.(turn) ?? books.recordTurn(turn).then(() => false);
      bookings.push(booking);
      return within(
        async () => {
          await booking;
        },
        { ...bounds, fallback: undefined, what: 'write' },
      );
    },
    landed: async () =>
      bookings.length === 0
        ? undefined
        : (await Promise.allSettled(bookings)).every(
            (booked) => booked.status === 'fulfilled' && booked.value,
          ),
    lastSent: async (tenantId, sessionId, surface) =>
      (await lastSentInTime(tenantId, sessionId, surface)) ?? null,
    lastSentInTime,
    pilotArm: async (...args) => {
      const stored = await storedArm(ledgers, args, bounds);
      if (stored === undefined) return UNREAD_ARM;
      if (readOnly || !args[3].write) return stored;
      return within(() => books.pilotArm(...args), { ...bounds, fallback: stored, what: 'arm' });
    },
    replaceRereads: (tenantId, sessionId, calls) =>
      books.replaceRereads(tenantId, sessionId, calls),
  };
}
