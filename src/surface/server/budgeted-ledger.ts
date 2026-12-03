import type { TimedLedger } from '../../api/ledger-db.js';
import type { Ledger } from '../../base/ports/store/ledger.js';
import type { PilotArm } from '../../base/session/pilot-arm.js';
import { ClientGoneError } from '../../base/errors/http-errors.js';
import { errorClassFields, errorFields, errorMessage, log } from '../../base/util/log.js';
import type { DetachedWork } from '../../domain/search/detached-work.js';

const LEDGER_BUDGET_MS = 150;

function within<T>(
  call: Promise<T>,
  fallback: T,
  what: string,
  detached: DetachedWork,
): Promise<T> {
  const settled = call.catch((err) => {
    if (err instanceof ClientGoneError) {
      log.trail(
        `prompt hook ledger ${what} stopped: its client closed the connection`,
        errorClassFields(err),
      );
    } else {
      log.warn(`prompt hook ledger ${what} failed: ${errorMessage(err)}`, errorFields(err));
    }
    return fallback;
  });
  detached.detach(settled);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), LEDGER_BUDGET_MS);
    timer.unref();
  });
  return Promise.race([settled, late]).finally(() => clearTimeout(timer));
}

export interface HookLedgers {
  readonly books: Ledger;
  readonly reads: Ledger;
}

const UNREAD_ARM: PilotArm = 'holdout';

function storedArm(
  reads: Ledger,
  args: Parameters<Ledger['pilotArm']>,
  detached: DetachedWork,
): Promise<PilotArm | undefined> {
  const [tenantId, sessionId, rateBp, opts] = args;
  const read: Promise<PilotArm | undefined> = reads.pilotArm(tenantId, sessionId, rateBp, {
    ...opts,
    write: false,
  });
  return within(read, undefined, 'arm read', detached);
}

export function budgetedLedger(
  { books, reads }: HookLedgers,
  detached: DetachedWork,
  readOnly: boolean,
): TimedLedger {
  const lastSentInTime: TimedLedger['lastSentInTime'] = (tenantId, sessionId, surface) =>
    within(reads.lastSent(tenantId, sessionId, surface), undefined, 'read', detached);
  return {
    recordTurn: (turn) => within(books.recordTurn(turn), undefined, 'write', detached),
    lastSent: async (tenantId, sessionId, surface) =>
      (await lastSentInTime(tenantId, sessionId, surface)) ?? null,
    lastSentInTime,
    pilotArm: async (...args) => {
      const stored = await storedArm(reads, args, detached);
      if (stored === undefined) return UNREAD_ARM;
      if (readOnly || !args[3].write) return stored;
      return within(books.pilotArm(...args), stored, 'arm', detached);
    },
    replaceRereads: (tenantId, sessionId, calls) =>
      books.replaceRereads(tenantId, sessionId, calls),
  };
}
