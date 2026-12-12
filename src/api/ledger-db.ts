import type { LedgerTurn } from '../base/ports/store.js';
import type { Ledger, TokenSurface, TokenUse } from '../base/ports/store/ledger.js';
import type { LastSent } from '../base/session/skip-unchanged.js';
import { readOnlyOf, type Context, type GlobalInReach, type LedgerHome } from './types.js';
import {
  createDeliveryRecorder,
  type DeliveryFault,
  type DeliveryRecorder,
} from './delivery/delivery-recorder.js';
import type {
  DeliveryEventInput,
  DeliveryEventType,
  DeliveryRuntime,
  DeliveryWriteStore,
} from '../base/session/delivery.js';
import { payloadRuntime } from './delivery/delivery-event.js';
import type { HookRuntime } from '../base/session/capture-contract.js';
import { errorMessage, log, errorFields } from '../base/util/log.js';
import { rethrowIfRequestExpired } from '../base/errors/http-errors.js';

/** Where a call's ledger can sit: its own store, else the operator's global one; a shared store
 * has no `global`. */
export interface LedgerReach {
  readonly local?: LedgerHome;
  readonly global?: GlobalInReach;
  /** Under HIPPO_READ_ONLY=1 the rows are still read, so a skip decision holds, and never booked. */
  readonly readOnly?: true;
}

function homeOf(global: GlobalInReach): LedgerHome {
  return {
    ledger: global.store.ledger,
    folderFiles: global.store.folderFiles,
    config: global.config,
  };
}

/** Only a store that keeps a ledger has one, and a local one needs a reach that says the caller
 * has a store. */
export function ledgerReachOf(
  ctx: Pick<Context, 'reach' | 'config'>,
  shared?: boolean,
): LedgerReach {
  const local = ctx.reach?.hasLocal === true ? ctx.reach.ledger : undefined;
  const reach: LedgerReach = shared === true ? { local } : { local, global: ctx.reach?.global };
  return readOnlyOf(ctx) ? { ...reach, readOnly: true } : reach;
}

/** The call's own store, else the global store (the prompt hook fires where none is); null with
 * neither. */
export function ledgerHome(reach: LedgerReach): LedgerHome | null {
  if (reach.local !== undefined) return reach.local;
  const { global } = reach;
  return global === undefined ? null : homeOf(global);
}

/** Books one row in ledgerHome's store, best-effort. */
export async function bookTokenUse(use: TokenUse, reach: LedgerReach): Promise<void> {
  if (reach.readOnly === true) return;
  await ledgerHome(reach)?.ledger.recordTurn({ uses: [use] });
}

/** Books a turn's rows and then its delivery event on one connection of ledgerHome's store,
 * best-effort. */
export async function bookLedgerTurn(turn: LedgerTurn, reach: LedgerReach): Promise<void> {
  if (reach.readOnly === true) return;
  await ledgerHome(reach)?.ledger.recordTurn(turn);
}

/** bookLedgerTurn where each row is its own attempt: a row that fails is noted and the rest
 * still land. */
export async function bookLedgerTurnPerRow(
  turn: Omit<LedgerTurn, 'perRow'>,
  reach: LedgerReach,
): Promise<void> {
  if (reach.readOnly === true) return;
  await ledgerHome(reach)?.ledger.recordTurn({ ...turn, perRow: true });
}

/** What the session last sent on `surface` in ledgerHome's store; null with no ledger, no row or
 * a failed read; undefined when a read with a time budget gave no answer in time. */
export async function ledgerLastSent(
  tenantId: string,
  sessionId: string | null | undefined,
  surface: TokenSurface,
  reach: LedgerReach,
): Promise<LastSent | null | undefined> {
  const home = ledgerHome(reach);
  if (home === null) return null;
  const { ledger } = home;
  return timed(ledger)
    ? ledger.lastSentInTime(tenantId, sessionId, surface)
    : ledger.lastSent(tenantId, sessionId, surface);
}

export interface TimedLedger extends Ledger {
  lastSentInTime(
    tenantId: string,
    sessionId: string | null | undefined,
    surface: TokenSurface,
  ): Promise<LastSent | null | undefined>;
  /** Once every turn it was asked to book has settled, also one past its budget: whether every
   * row of them saved; undefined when it was asked to book none. */
  landed(): Promise<boolean | undefined>;
}

function timed(ledger: Ledger): ledger is TimedLedger {
  return 'lastSentInTime' in ledger;
}

/** Once every turn booked in ledgerHome's store has settled, whether every row of them saved;
 * undefined when none was booked, and at once for a ledger whose bookings never outlive their
 * call. */
export async function ledgerLanded(reach: LedgerReach): Promise<boolean | undefined> {
  const ledger = ledgerHome(reach)?.ledger;
  if (ledger === undefined || !timed(ledger)) return undefined;
  return ledger.landed();
}

/** What a hook's delivery row says about the call it records. */
export interface DeliveryStart {
  stdinText: string | undefined;
  runtime: HookRuntime;
  eventType?: DeliveryEventType;
  /** The host's own session id from its environment, used when the payload names none. */
  envSessionId: string | undefined;
  /** Passed through to the recorder; only tests set it. */
  fault?: DeliveryFault;
  shared?: boolean;
  now?: Date;
  startedMs?: number;
}

export function deliveryRuntimeOf(
  start: Pick<DeliveryStart, 'stdinText' | 'runtime'>,
): DeliveryRuntime {
  return start.runtime === 'copilot' ? 'copilot' : payloadRuntime(start.stdinText);
}

export interface DeliveryHome {
  readonly home: LedgerHome;
  readonly writeStore: DeliveryWriteStore;
}

export function deliveryHome(ctx: Context, shared?: boolean): DeliveryHome | null {
  if (readOnlyOf(ctx)) return null;
  const reach = ledgerReachOf(ctx, shared);
  const home = ledgerHome(reach);
  if (home === null || !home.config.deliveryLedger.enabled) return null;
  const writeStore = home !== reach.local || ctx.reach?.isGlobal === true ? 'global' : 'local';
  return { home, writeStore };
}

export async function startDeliveryRecorder(
  ctx: Context,
  start: DeliveryStart,
): Promise<DeliveryRecorder | null> {
  try {
    const delivery = deliveryHome(ctx, start.shared);
    if (delivery === null) return null;
    const { home, writeStore } = delivery;
    return createDeliveryRecorder({
      ledger: home.ledger,
      storeHash: (await home.folderFiles.home()).hash,
      writeStore,
      tenantId: ctx.tenantId,
      stdinText: start.stdinText,
      envSessionId: start.envSessionId,
      runtime: deliveryRuntimeOf(start),
      eventType: start.eventType,
      fault: start.fault,
      now: start.now ?? ctx.infra.clock(),
      startedMs: start.startedMs,
    });
  } catch (error) {
    rethrowIfRequestExpired(error);
    log.warn(`delivery ledger skipped: ${errorMessage(error)}`, errorFields(error));
    return null;
  }
}

/** A recorder for `hippo capture-error`, only when the failure log and the ledger are one store,
 * so `failure_id` never points into another. */
export async function startToolFailureRecorder(
  ctx: Context,
  start: Omit<DeliveryStart, 'eventType'>,
): Promise<DeliveryRecorder | null> {
  const reach = ledgerReachOf(ctx);
  // ledgerHome is the call's own store only when it is the local one.
  if (reach.local === undefined) return null;
  return startDeliveryRecorder(ctx, { ...start, eventType: 'tool-failure' });
}

/** The recorder's event for a turn to write after its rows; undefined with no recorder, a second
 * take or a failure. */
export function takeDelivery(rec: DeliveryRecorder | null): DeliveryEventInput | undefined {
  if (rec === null) return undefined;
  try {
    return rec.takeEvent() ?? undefined;
  } catch (error) {
    log.error(`delivery ledger write failed: ${errorMessage(error)}`, errorFields(error));
    return undefined;
  }
}

/** Writes the recorder's event; a second flush is a no-op. A recorder started before the request
 * that flushes it passes that request's `ctx`, so the write takes the request's handle and lock
 * wait. */
export async function flushDeliveryRecorder(
  rec: DeliveryRecorder | null,
  ctx?: Pick<Context, 'reach' | 'store' | 'config'>,
): Promise<void> {
  const event = takeDelivery(rec);
  if (rec === null || event === undefined) return;
  const ledger =
    (ctx === undefined ? undefined : ledgerHome(ledgerReachOf(ctx))?.ledger) ?? rec.ledger;
  await ledger.recordTurn({ uses: [], delivery: event });
}
