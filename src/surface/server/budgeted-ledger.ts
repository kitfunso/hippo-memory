import type { Ledger } from '../../base/ports/store/ledger.js';
import { hashArm } from '../../base/session/pilot-arm.js';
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

export function budgetedLedger(ledger: Ledger, detached: DetachedWork, readOnly: boolean): Ledger {
  return {
    recordTurn: (turn) => within(ledger.recordTurn(turn), undefined, 'write', detached),
    lastSent: (tenantId, sessionId, surface) =>
      within(ledger.lastSent(tenantId, sessionId, surface), null, 'read', detached),
    pilotArm: async (tenantId, sessionId, rateBp, opts) =>
      readOnly
        ? hashArm(sessionId, rateBp)
        : within(
            ledger.pilotArm(tenantId, sessionId, rateBp, opts),
            hashArm(sessionId, rateBp),
            'arm',
            detached,
          ),
    replaceRereads: (tenantId, sessionId, calls) =>
      ledger.replaceRereads(tenantId, sessionId, calls),
  };
}
