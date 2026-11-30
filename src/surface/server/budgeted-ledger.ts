import type { Ledger } from '../../base/ports/store/ledger.js';
import { hashArm, type PilotArm } from '../../base/session/pilot-arm.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import type { DetachedWork } from '../../domain/search/detached-work.js';

const LEDGER_BUDGET_MS = 150;

function within<T>(
  call: Promise<T>,
  fallback: T,
  what: string,
  detached: DetachedWork,
): Promise<T> {
  const settled = call.catch((err) => {
    log.warn(`prompt hook ledger ${what} failed: ${errorMessage(err)}`, errorFields(err));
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

async function storedOrHashArm(
  reads: Ledger,
  args: Parameters<Ledger['pilotArm']>,
): Promise<PilotArm> {
  const [tenantId, sessionId, rateBp, opts] = args;
  try {
    return await reads.pilotArm(tenantId, sessionId, rateBp, { ...opts, write: false });
  } catch (err) {
    log.warn(`prompt hook ledger arm read failed: ${errorMessage(err)}`, errorFields(err));
    return hashArm(sessionId, rateBp);
  }
}

export function budgetedLedger(
  { books, reads }: HookLedgers,
  detached: DetachedWork,
  readOnly: boolean,
): Ledger {
  return {
    recordTurn: (turn) => within(books.recordTurn(turn), undefined, 'write', detached),
    lastSent: (tenantId, sessionId, surface) =>
      within(books.lastSent(tenantId, sessionId, surface), null, 'read', detached),
    pilotArm: async (...args) => {
      const stored = await storedOrHashArm(reads, args);
      if (readOnly || !args[3].write) return stored;
      return within(books.pilotArm(...args), stored, 'arm', detached);
    },
    replaceRereads: (tenantId, sessionId, calls) =>
      books.replaceRereads(tenantId, sessionId, calls),
  };
}
