// hippo.db's Ledger group: a turn's token-ledger rows, the pilot arm and delivery events.
import {
  HOOK_DB_WAIT_MS,
  sessionOf,
  withWriteScope,
  type DatabaseSyncLike,
  isSqliteBusy,
  noteStoreBusy,
  type RequestStores,
} from '../../../db/index.js';
import { errorMessage, expectedErrorText, log, errorFields } from '../../../base/util/log.js';
import { firstPilotArmHash } from './token-ledger-rows.js';
import { recordTokenUse, lastSentState, recordRereads } from './token-ledger.js';
import { hashArm, type PilotArm } from '../../../base/session/pilot-arm.js';
import {
  type DeliveryPruneSchedule,
  writeDeliveryEventOnHandle,
  deliveryPruneSchedule,
  writeDeliveryEventVia,
  readEmittedBlocks,
  writeSessionEvidence,
} from './delivery-ledger.js';
import type { Ledger, LedgerTurn, PilotArmOptions } from '../../../base/ports/store/ledger.js';
import type { DeliveryEventInput } from '../../../base/session/delivery.js';
import type { OnHandle } from '../runtime/open.js';
import { answered, bound } from '../runtime/bound.js';
import { ALL_TENANTS, type TenantId } from '../../../base/util/tenant.js';

// One token_ledger row per session names its pilot arm, `hippo` or `holdout`, with the holdout rate
// in basis points in `items`; readers outside this repo depend on these rows, so their shape is
// fixed.
/** The session's first stored arm, or null; never writes. */
function readPilotArm(
  db: DatabaseSyncLike,
  sessionId: string,
  tenantId: TenantId,
): PilotArm | null {
  const row = firstPilotArmHash(db, sessionId, tenantId);
  return row?.block_hash === 'holdout' || row?.block_hash === 'hippo' ? row.block_hash : null;
}

interface EnsurePilotArmOptions {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly rateBp: number;
  readonly opts?: { ownTenantOnly?: boolean; now?: string };
}

/** The stored arm, else the hash arm written once; on any error the hash arm comes back
 * unrecorded. */
// The wait is the caller's lock-wait scope (a hook's 1 s, a server request's 250 ms); it holds on a
// handle opened in that scope.
function ensurePilotArm(
  db: DatabaseSyncLike,
  { tenantId, sessionId, rateBp, opts = {} }: EnsurePilotArmOptions,
): PilotArm {
  const hashed = hashArm(sessionId, rateBp);
  // On one machine a session has one arm, so any tenant's row counts unless the caller holds only
  // its own.
  const readTenant = opts.ownTenantOnly ? tenantId : ALL_TENANTS;
  try {
    // A stored row is the common case after the first prompt, so it must not take the write lock.
    const existing = readPilotArm(db, sessionId, readTenant);
    if (existing !== null) return existing;
    return withWriteScope(
      db,
      'pilot_arm',
      () => {
        const stored = readPilotArm(db, sessionId, readTenant);
        if (stored === null) {
          recordTokenUse(db, {
            tenantId,
            sessionId,
            surface: 'pilot',
            event: 'arm',
            items: rateBp,
            tokens: 0,
            hash: hashed,
            now: opts.now,
          });
        }
        return stored ?? hashed;
      },
      { busyWaitMs: sessionOf(db)?.busyWaitMs ?? HOOK_DB_WAIT_MS },
    );
  } catch (err) {
    // A prompt hook must not fail on pilot bookkeeping; concurrent callers still agree on the hash
    // arm.
    log.debug(`pilot arm not stored, using the hash arm: ${errorMessage(err)}`, errorFields(err));
    return hashed;
  }
}

// SQLite's result codes for a hippo.db it cannot read: a corrupt image, and a file that is no
// database.
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/** Why a ledger row did not land: the store is `busy`, it has no ledger to write to (`absent`),
 * or the write failed for a reason nobody planned for (`unexpected`). */
type LedgerSkip = 'busy' | 'absent' | 'unexpected';

/** The one rule for a skipped ledger row. `absent` is a store with no token_ledger table or a
 * hippo.db SQLite cannot read; the command that owns the store reports that, and a hook must
 * stay quiet about it. */
function ledgerSkipClass<E>(error: E): LedgerSkip {
  if (isSqliteBusy(error)) return 'busy';
  const code = error instanceof Error && 'errcode' in error ? error.errcode : undefined;
  if (code === SQLITE_CORRUPT || code === SQLITE_NOTADB) return 'absent';
  return errorMessage(error).includes('no such table: token_ledger') ? 'absent' : 'unexpected';
}

/** Says why a ledger row did not land, at the level its class earns: busy warns once through
 * noteStoreBusy, absent is debug with no stack, unexpected warns once with the error class and
 * stack. */
function noteLedgerRowSkipped<E>(error: E, session: RequestStores | undefined): void {
  const skip = ledgerSkipClass(error);
  if (skip === 'busy') {
    noteStoreBusy('token ledger row skipped', session);
    return;
  }
  if (skip === 'absent') {
    log.debug(`token ledger row skipped: ${expectedErrorText(error)}`);
    return;
  }
  log.warnThenDebug(
    'token-ledger-row',
    `token ledger row skipped: ${errorMessage(error)}`,
    errorFields(error),
  );
}

/** The turn's rows on `db`: each its own attempt with `perRow`, else up to the first that fails. */
function recordRows(
  db: DatabaseSyncLike,
  turn: LedgerTurn,
  session: RequestStores | undefined,
): boolean {
  let saved = true;
  try {
    for (const use of turn.uses) {
      if (turn.perRow !== true) {
        recordTokenUse(db, use);
        continue;
      }
      try {
        recordTokenUse(db, use);
      } catch (error) {
        saved = false;
        noteLedgerRowSkipped(error, session);
      }
    }
  } catch (error) {
    noteLedgerRowSkipped(error, session);
    return false;
  }
  return saved;
}

/** The delivery event on the rows' own handle, so it costs no second open; a failed write is
 * logged. */
function recordDelivery(
  db: DatabaseSyncLike,
  input: DeliveryEventInput,
  prune: DeliveryPruneSchedule,
): void {
  try {
    writeDeliveryEventOnHandle(db, input, prune);
  } catch (error) {
    log.error(`delivery ledger write failed: ${errorMessage(error)}`, errorFields(error));
  }
}

/** The opener a ledger writes through, the session its busy skips tell, and its delivery prune
 * schedule. */
interface LedgerWiring {
  readonly on: OnHandle;
  readonly session: RequestStores | undefined;
  readonly prune: DeliveryPruneSchedule;
}

/** Books a turn's rows, then its delivery event; a store that will not open still gets the event
 * tried on its own. */
function recordTurnVia({ on, session, prune }: LedgerWiring, turn: LedgerTurn): boolean {
  const { delivery } = turn;
  let opened = false;
  try {
    return on((db) => {
      opened = true;
      const saved = recordRows(db, turn, session);
      if (delivery !== undefined) recordDelivery(db, delivery, prune);
      return saved;
    });
  } catch (error) {
    // With no rows tried, the event's own failure line is the only one true.
    if (turn.uses.length > 0) noteLedgerRowSkipped(error, session);
    if (!opened && delivery !== undefined) writeDeliveryEventVia(on, delivery, prune);
    return turn.uses.length === 0;
  }
}

/** `read`, or `fallback` once the failure is noted on `session`, so a hook never fails on its
 * ledger. */
function noting<T>(session: RequestStores | undefined, read: () => T, fallback: () => T): T {
  try {
    return read();
  } catch (error) {
    noteLedgerRowSkipped(error, session);
    return fallback();
  }
}

/** The session's pilot arm: `write` books it as ensurePilotArm does, else the stored arm or the
 * hash arm. */
function pilotArm(
  db: DatabaseSyncLike,
  tenantId: string,
  sessionId: string,
  rateBp: number,
  opts: PilotArmOptions,
): PilotArm {
  const { ownTenantOnly } = opts;
  return opts.write
    ? ensurePilotArm(db, { tenantId, sessionId, rateBp, opts: { ownTenantOnly } })
    : (readPilotArm(db, sessionId, ownTenantOnly ? tenantId : ALL_TENANTS) ??
        hashArm(sessionId, rateBp));
}

export function sqliteLedger(on: OnHandle, session?: RequestStores): Ledger {
  const wiring: LedgerWiring = { on, session, prune: deliveryPruneSchedule() };
  return {
    recordTurn: (turn) =>
      answered(() => {
        recordTurnVia(wiring, turn);
      }),
    recordTurnSaved: (turn) => answered(() => recordTurnVia(wiring, turn)),
    lastSent: (tenantId, sessionId, surface) =>
      answered(() =>
        noting(
          session,
          () => on((db) => lastSentState(db, tenantId, sessionId, surface)),
          () => null,
        ),
      ),
    pilotArm: (tenantId, sessionId, rateBp, opts) =>
      answered(() =>
        noting(
          session,
          () => on((db) => pilotArm(db, tenantId, sessionId, rateBp, opts)),
          () => hashArm(sessionId, rateBp),
        ),
      ),
    ...bound<Required<Pick<Ledger, 'replaceRereads' | 'emittedBlocks' | 'recordEvidence'>>>(on, {
      replaceRereads: recordRereads,
      emittedBlocks: readEmittedBlocks,
      recordEvidence: (db, events) => writeSessionEvidence(db, events, wiring.prune),
    }),
  };
}
