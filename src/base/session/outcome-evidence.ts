import type { DeliveryEvidence } from './delivery-evidence.js';

/** What a source system reported about the work a session did. */
export type OutcomeSignal =
  | 'resolved-check'
  | 'failed-check'
  | 'explicit-correction'
  | 'revert'
  | 'repeated-error'
  | 'unknown';

/** Whether a memory was seen to shape the work (`observed`), judged to have shaped it
 * (`judged`), or neither is known. */
export type Application = 'observed' | 'judged' | 'unknown';

/** One outcome a source system reported for a session's work. */
export interface OutcomeEvidence {
  subjectRef: string;
  tenantId: string;
  sessionId: string;
  signal: OutcomeSignal;
  source: string;
  rule: string;
  observedAt: string;
  evidenceRef: string | null;
  reverses: string | null;
}

/** The memories an outcome is said to concern, and how that is known. */
export interface Label {
  memoryIds: readonly string[];
  application: Application;
}

export type DroppedReason = 'not-delivered' | 'delivered-after-outcome';

export type UnknownReason =
  | 'no-label'
  | 'signal-unknown'
  | 'application-unknown'
  | 'other-tenant'
  | 'other-session'
  | 'no-delivery-evidence'
  | 'observed-at-invalid'
  | 'delivery-unconfirmed'
  | 'delivered-after-outcome'
  | 'not-delivered';

export type AttributionReason = UnknownReason | 'confirmed-delivery';

/** Which memories an outcome may credit. */
export interface Attribution {
  status: 'linked' | 'unknown';
  creditedIds: string[];
  candidateIds: string[];
  dropped: { memoryId: string; reason: DroppedReason }[];
  reason: AttributionReason;
}

const ZONED_ISO_8601 =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

function isRealZonedTime(text: string): boolean {
  const written = ZONED_ISO_8601.exec(text);
  const instant = Date.parse(text);
  if (written === null || !Number.isFinite(instant)) return false;
  const sign = written[6] === '-' ? -1 : 1;
  const offsetMinutes =
    written[6] === undefined ? 0 : sign * (Number(written[7]) * 60 + Number(written[8]));
  const wall = new Date(instant + offsetMinutes * 60_000);
  const read = [
    wall.getUTCFullYear(),
    wall.getUTCMonth() + 1,
    wall.getUTCDate(),
    wall.getUTCHours(),
    wall.getUTCMinutes(),
  ];
  return read.every((field, i) => field === Number(written[i + 1]));
}

const unknown = (reason: UnknownReason): Attribution => ({
  status: 'unknown',
  creditedIds: [],
  candidateIds: [],
  dropped: [],
  reason,
});

function refusal(
  evidence: OutcomeEvidence,
  delivery: DeliveryEvidence,
  label: Label,
): UnknownReason | null {
  if (evidence.signal === 'unknown') return 'signal-unknown';
  if (label.application === 'unknown') return 'application-unknown';
  if (evidence.tenantId !== delivery.tenantId) return 'other-tenant';
  if (evidence.sessionId !== delivery.sessionId) return 'other-session';
  if (delivery.gaps.length > 0) return 'no-delivery-evidence';
  return isRealZonedTime(evidence.observedAt) ? null : 'observed-at-invalid';
}

function unknownReason(
  candidateIds: readonly string[],
  dropped: Attribution['dropped'],
): UnknownReason {
  if (candidateIds.length > 0) return 'delivery-unconfirmed';
  return dropped.every((d) => d.reason === 'delivered-after-outcome')
    ? 'delivered-after-outcome'
    : 'not-delivered';
}

interface Delivered {
  at: number;
  confirmed: boolean;
}

function deliveriesByMemory(delivery: DeliveryEvidence): Map<string, Delivered[]> {
  const byMemory = new Map<string, Delivered[]>();
  for (const turn of delivery.turns) {
    for (const id of turn.ids) {
      const seen = byMemory.get(id.memoryId) ?? [];
      seen.push({ at: Date.parse(id.deliveredAt), confirmed: id.confirmation === 'confirmed' });
      byMemory.set(id.memoryId, seen);
    }
  }
  return byMemory;
}

/**
 * Which of `label`'s memories `evidence` may credit, from what the session was delivered. The
 * outcome and the delivery evidence must name the same tenant and session. A memory is credited
 * only when the label names it, the session delivered it at or before `observedAt` (each id's
 * `deliveredAt`, not its turn's `ts`), and the host confirmed that delivery; every other case stays
 * unknown, and so does every case where the delivery evidence names a gap. `observedAt` must be
 * ISO 8601 with a `T` between the date and the time and a zone, `Z` or `+hh:mm`/`-hh:mm`, and it
 * must name a real date and time. A space separator, a `+hhmm` offset, a lowercase `z`, a missing
 * zone and a date that does not exist, such as `2026-02-30T00:00Z`, answer `observed-at-invalid`,
 * so no time is read in the host's local zone.
 */
export function attributeOutcome(
  evidence: OutcomeEvidence,
  delivery: DeliveryEvidence,
  label?: Label,
): Attribution {
  if (label === undefined || label.memoryIds.length === 0) return unknown('no-label');
  const refused = refusal(evidence, delivery, label);
  if (refused !== null) return unknown(refused);
  const observedAt = Date.parse(evidence.observedAt);
  const byMemory = deliveriesByMemory(delivery);
  const creditedIds: string[] = [];
  const candidateIds: string[] = [];
  const dropped: Attribution['dropped'] = [];
  for (const memoryId of new Set(label.memoryIds)) {
    const seen = byMemory.get(memoryId);
    if (seen === undefined) {
      dropped.push({ memoryId, reason: 'not-delivered' });
      continue;
    }
    const before = seen.filter((d) => d.at <= observedAt);
    if (before.length === 0) dropped.push({ memoryId, reason: 'delivered-after-outcome' });
    else if (before.some((d) => d.confirmed)) creditedIds.push(memoryId);
    else candidateIds.push(memoryId);
  }
  if (creditedIds.length > 0) {
    return { status: 'linked', creditedIds, candidateIds, dropped, reason: 'confirmed-delivery' };
  }
  return { ...unknown(unknownReason(candidateIds, dropped)), candidateIds, dropped };
}
