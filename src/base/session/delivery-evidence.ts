import {
  isSessionEvidenceEvent,
  type DeliveryBlockState,
  type DeliveryEventType,
  type DeliverySessionState,
  type DeliveryWriteStore,
} from './delivery.js';

/** `emitted` is hippo's own record that the block was sent; `confirmed` adds the host's record
 * that the model received it. */
export type DeliveryConfirmation = 'emitted' | 'confirmed';

/** One memory a turn delivered. `eventId` and `deliveredAt` are the id and `ts` of the ledger row
 * the id was kept from, the numbered row or one of its duplicates. A confirmed id keeps the
 * earliest row whose own candidate emitted it and whose event id the host confirmed. Any other id
 * keeps the earliest row that emitted it, else the earliest row that reused it. */
export interface DeliveredId {
  memoryId: string;
  outcome: 'emitted' | 'reused';
  sourceStore: DeliveryWriteStore;
  confirmation: DeliveryConfirmation;
  eventId: number;
  deliveredAt: string;
}

/** One ledger event of the session, with the memories it delivered. */
export interface DeliveryTurn {
  eventId: number;
  ts: string;
  eventType: DeliveryEventType;
  blockState: DeliveryBlockState;
  ids: DeliveredId[];
}

/** A tool failure the session logged. */
export interface DeliveryToolFailure {
  eventId: number;
  ts: string;
  failureId: number | null;
  toolUseId: string | null;
}

/** A link from the session to an artifact it produced. */
export interface SessionLink {
  eventId: number;
  ts: string;
  artifactRef: string;
}

/** What the ledger cannot say about the session: `no-ledger-rows` (ledger off, or no event for
 * the session) and `no-ledger-table` (a store that never ran the ledger's migration). */
export type DeliveryGap = 'no-ledger-rows' | 'no-ledger-table';

/** What one session was delivered, read from the delivery ledger. `turns` are in `(ts, id)`
 * order; `subagentEvents` counts the sub-agent events that are not turns. */
export interface DeliveryEvidence {
  tenantId: string;
  sessionId: string;
  turns: DeliveryTurn[];
  toolFailures: DeliveryToolFailure[];
  links: SessionLink[];
  subagentEvents: number;
  gaps: DeliveryGap[];
}

/** One ledger event as the reader selects it. */
export interface DeliveryEventRecord {
  id: number;
  ts: string;
  eventType: DeliveryEventType;
  blockState: DeliveryBlockState;
  sessionState: DeliverySessionState;
  duplicateOf: number | null;
  toolUseId: string | null;
  failureId: number | null;
}

/** One delivered candidate row as the reader selects it. */
export interface DeliveryCandidateRecord {
  eventId: number;
  memoryId: string;
  sourceStore: DeliveryWriteStore;
  outcome: 'emitted' | 'reused';
}

/** What the host confirmed, and what the session produced: `confirms` are the ledger event ids
 * whose block the host showed the model, `links` the artifacts the session created. */
export interface DeliveryEvidenceOptions {
  confirms?: readonly number[];
  links?: readonly SessionLink[];
}

const isTurnRow = (e: DeliveryEventRecord): boolean =>
  e.sessionState !== 'subagent' &&
  e.eventType !== 'tool-failure' &&
  !isSessionEvidenceEvent(e.eventType);

function turnOfEvents(events: readonly DeliveryEventRecord[]): Map<number, number> {
  const turnOf = new Map<number, number>();
  for (const e of events) if (e.duplicateOf === null && isTurnRow(e)) turnOf.set(e.id, e.id);
  for (const e of events) {
    if (e.duplicateOf !== null && isTurnRow(e) && turnOf.get(e.duplicateOf) === e.duplicateOf) {
      turnOf.set(e.id, e.duplicateOf);
    }
  }
  return turnOf;
}

function failureIdsOfDuplicates(events: readonly DeliveryEventRecord[]): Map<number, number> {
  const failureIds = new Map<number, number>();
  for (const e of events) {
    if (e.duplicateOf !== null && e.failureId !== null && !failureIds.has(e.duplicateOf)) {
      failureIds.set(e.duplicateOf, e.failureId);
    }
  }
  return failureIds;
}

function keepId(
  ids: Map<string, DeliveredId>,
  c: DeliveryCandidateRecord,
  row: Pick<DeliveryEventRecord, 'id' | 'ts'>,
  confirmed: boolean,
): void {
  const held = ids.get(c.memoryId);
  const confirmedHere = c.outcome === 'emitted' && confirmed;
  const kept = { eventId: row.id, deliveredAt: row.ts };
  if (held === undefined || (held.outcome === 'reused' && c.outcome === 'emitted')) {
    ids.set(c.memoryId, {
      memoryId: c.memoryId,
      outcome: c.outcome,
      sourceStore: c.sourceStore,
      confirmation: confirmedHere ? 'confirmed' : 'emitted',
      ...kept,
    });
  } else if (confirmedHere && held.outcome === 'emitted' && held.confirmation === 'emitted') {
    ids.set(c.memoryId, {
      ...held,
      sourceStore: c.sourceStore,
      confirmation: 'confirmed',
      ...kept,
    });
  }
}

function idsByTurn(
  events: readonly DeliveryEventRecord[],
  turnOf: ReadonlyMap<number, number>,
  candidates: readonly DeliveryCandidateRecord[],
  confirmed: ReadonlySet<number>,
): Map<number, Map<string, DeliveredId>> {
  const byEvent = new Map<number, DeliveryCandidateRecord[]>();
  for (const c of candidates) {
    const rows = byEvent.get(c.eventId);
    if (rows === undefined) byEvent.set(c.eventId, [c]);
    else rows.push(c);
  }
  const idsOf = new Map<number, Map<string, DeliveredId>>();
  for (const e of events) {
    const turn = turnOf.get(e.id);
    if (turn === undefined) continue;
    const ids = idsOf.get(turn) ?? new Map<string, DeliveredId>();
    for (const c of byEvent.get(e.id) ?? []) keepId(ids, c, e, confirmed.has(e.id));
    idsOf.set(turn, ids);
  }
  return idsOf;
}

/**
 * The evidence for one tenant's session from its ledger rows. `events` come in `(ts, id)` order. A
 * row with `duplicateOf` joins the numbered turn it points at and is never a turn of its own: an id
 * emitted on the turn or on any of its duplicates is `emitted`, an id only reused stays `reused`,
 * and each id appears once per turn. A folded turn keeps the `blockState` of its numbered row, so a
 * row that reused its block can list ids a duplicate emitted. `confirms` are ledger event ids: an
 * id is confirmed only when a row whose own candidate emitted it, the numbered row or a duplicate,
 * is in `confirms`; a reused id is never confirmed. A confirmed id keeps the earliest row that
 * emitted it and is in `confirms`; any other id keeps the earliest row that emitted it, else the
 * earliest row that reused it. A tool failure whose numbered row holds no failure id takes it from
 * the first duplicate that holds one. `session-link` and `delivery-confirm` rows are never turns;
 * pass what they say as `links` and `confirms`.
 */
export function assembleDeliveryEvidence(
  session: { tenantId: string; sessionId: string },
  events: readonly DeliveryEventRecord[],
  candidates: readonly DeliveryCandidateRecord[],
  { confirms = [], links = [] }: DeliveryEvidenceOptions = {},
): DeliveryEvidence {
  const idsOf = idsByTurn(events, turnOfEvents(events), candidates, new Set(confirms));
  const duplicateFailureIds = failureIdsOfDuplicates(events);
  const turns: DeliveryTurn[] = [];
  const toolFailures: DeliveryToolFailure[] = [];
  let subagentEvents = 0;
  for (const e of events) {
    if (e.duplicateOf !== null || isSessionEvidenceEvent(e.eventType)) continue;
    if (e.sessionState === 'subagent') {
      subagentEvents += 1;
    } else if (e.eventType === 'tool-failure') {
      toolFailures.push({
        eventId: e.id,
        ts: e.ts,
        failureId: e.failureId ?? duplicateFailureIds.get(e.id) ?? null,
        toolUseId: e.toolUseId,
      });
    } else {
      const { id: eventId, ts, eventType, blockState } = e;
      turns.push({
        eventId,
        ts,
        eventType,
        blockState,
        ids: [...(idsOf.get(eventId)?.values() ?? [])],
      });
    }
  }
  return {
    tenantId: session.tenantId,
    sessionId: session.sessionId,
    turns,
    toolFailures,
    links: [...links],
    subagentEvents,
    gaps: events.every((e) => e.duplicateOf !== null || isSessionEvidenceEvent(e.eventType))
      ? ['no-ledger-rows']
      : [],
  };
}
