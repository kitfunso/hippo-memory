import { describe, it, expect } from 'vitest';
import type { DeliveryEvidence, DeliveredId } from '../../src/base/session/delivery-evidence.js';
import { attributeOutcome, type Label, type OutcomeEvidence } from '../../src/base/session/outcome-evidence.js';

const T0 = '2026-10-01T00:00:00.000Z';
const T1 = '2026-10-01T00:01:00.000Z';
const T2 = '2026-10-01T00:02:00.000Z';
const T3 = '2026-10-01T00:03:00.000Z';

type StubId = Omit<DeliveredId, 'deliveredAt' | 'eventId'> & { deliveredAt: string | undefined };

const id = (memoryId: string, confirmation: DeliveredId['confirmation'], deliveredAt?: string): StubId => ({
  memoryId,
  outcome: 'emitted',
  sourceStore: 'local',
  confirmation,
  deliveredAt,
});

function deliveries(...turns: Array<[ts: string, ids: StubId[]]>): DeliveryEvidence {
  return {
    tenantId: 'tenant-a',
    sessionId: 'sess-a',
    turns: turns.map(([ts, ids], n) => ({
      eventId: n + 1,
      ts,
      eventType: 'prompt-submit',
      blockState: 'sent',
      ids: ids.map((i) => ({ ...i, eventId: n + 1, deliveredAt: i.deliveredAt ?? ts })),
    })),
    toolFailures: [],
    links: [],
    subagentEvents: 0,
    gaps: [],
  };
}

const outcome = (o: Partial<OutcomeEvidence> = {}): OutcomeEvidence => ({
  subjectRef: 'github://github.com/acme/app/pull/7',
  tenantId: 'tenant-a',
  sessionId: 'sess-a',
  signal: 'resolved-check',
  source: 'ci',
  rule: 'check-passed',
  observedAt: T2,
  evidenceRef: null,
  reverses: null,
  ...o,
});

const label = (memoryIds: string[], application: Label['application'] = 'observed'): Label => ({
  memoryIds,
  application,
});

describe('attributeOutcome', () => {
  it('credits nothing without a label, whatever the session was delivered', () => {
    const delivered = deliveries([T0, [id('m1', 'confirmed'), id('m2', 'confirmed')]]);
    expect(attributeOutcome(outcome(), delivered)).toEqual({
      status: 'unknown',
      creditedIds: [],
      candidateIds: [],
      dropped: [],
      reason: 'no-label',
    });
    expect(attributeOutcome(outcome(), delivered, label([])).creditedIds).toEqual([]);
  });

  it('links exactly the confirmed ids a label names in the same session', () => {
    const delivered = deliveries([T0, [id('m1', 'confirmed'), id('m2', 'confirmed'), id('m3', 'confirmed')]]);
    expect(attributeOutcome(outcome(), delivered, label(['m1', 'm3']))).toEqual({
      status: 'linked',
      creditedIds: ['m1', 'm3'],
      candidateIds: [],
      dropped: [],
      reason: 'confirmed-delivery',
    });
  });

  it('credits only the confirmed id of a mixed label and lists the emitted one as a candidate', () => {
    const delivered = deliveries([T0, [id('m1', 'confirmed'), id('m2', 'emitted')]]);
    const got = attributeOutcome(outcome(), delivered, label(['m1', 'm2']));
    expect(got.status).toBe('linked');
    expect(got.creditedIds).toEqual(['m1']);
    expect(got.candidateIds).toEqual(['m2']);
  });

  it('drops a label id the session never delivered, and is unknown when none is left', () => {
    const delivered = deliveries([T0, [id('m1', 'confirmed')]]);
    const mixed = attributeOutcome(outcome(), delivered, label(['m1', 'ghost']));
    expect(mixed.creditedIds).toEqual(['m1']);
    expect(mixed.dropped).toEqual([{ memoryId: 'ghost', reason: 'not-delivered' }]);
    const none = attributeOutcome(outcome(), delivered, label(['ghost']));
    expect(none).toMatchObject({ status: 'unknown', creditedIds: [], reason: 'not-delivered' });
    expect(none.dropped).toEqual([{ memoryId: 'ghost', reason: 'not-delivered' }]);
  });

  it('is unknown with the emitted ids as candidates when no delivery was confirmed', () => {
    const delivered = deliveries([T0, [id('m1', 'emitted'), id('m2', 'emitted')]]);
    expect(attributeOutcome(outcome(), delivered, label(['m1', 'm2']))).toEqual({
      status: 'unknown',
      creditedIds: [],
      candidateIds: ['m1', 'm2'],
      dropped: [],
      reason: 'delivery-unconfirmed',
    });
  });

  it('drops an id delivered only after the outcome was observed', () => {
    const delivered = deliveries([T0, [id('early', 'confirmed')]], [T3, [id('late', 'confirmed')]]);
    const got = attributeOutcome(outcome({ observedAt: T2 }), delivered, label(['early', 'late']));
    expect(got.creditedIds).toEqual(['early']);
    expect(got.dropped).toEqual([{ memoryId: 'late', reason: 'delivered-after-outcome' }]);
    const exact = attributeOutcome(outcome({ observedAt: T3 }), delivered, label(['late']));
    expect(exact.creditedIds).toEqual(['late']);
  });

  it('compares the outcome time with each id deliveredAt, not with the ts of its turn', () => {
    const delivered = deliveries([T0, [id('early', 'confirmed'), id('late', 'confirmed', T3)]]);
    const got = attributeOutcome(outcome({ observedAt: T2 }), delivered, label(['early', 'late']));
    expect(got.creditedIds).toEqual(['early']);
    expect(got.dropped).toEqual([{ memoryId: 'late', reason: 'delivered-after-outcome' }]);
    expect(attributeOutcome(outcome({ observedAt: T3 }), delivered, label(['late'])).creditedIds).toEqual(['late']);
  });

  it('names delivered-after-outcome when every label id was delivered only after the outcome', () => {
    const delivered = deliveries([T3, [id('a', 'confirmed'), id('b', 'confirmed')]]);
    expect(attributeOutcome(outcome({ observedAt: T2 }), delivered, label(['a', 'b']))).toEqual({
      status: 'unknown',
      creditedIds: [],
      candidateIds: [],
      dropped: [
        { memoryId: 'a', reason: 'delivered-after-outcome' },
        { memoryId: 'b', reason: 'delivered-after-outcome' },
      ],
      reason: 'delivered-after-outcome',
    });
  });

  it('names not-delivered when a dropped label id was never delivered at all', () => {
    const delivered = deliveries([T3, [id('late', 'confirmed')]]);
    const got = attributeOutcome(outcome({ observedAt: T2 }), delivered, label(['late', 'ghost']));
    expect(got.reason).toBe('not-delivered');
    expect(got.dropped.map((d) => d.reason)).toEqual(['delivered-after-outcome', 'not-delivered']);
  });

  it('credits an id whose earliest delivery was emitted only when a later one before the outcome was confirmed', () => {
    const delivered = deliveries(
      [T0, [id('m1', 'emitted')]],
      [T1, [id('m1', 'confirmed')]],
      [T3, [id('m1', 'confirmed')]],
    );
    const got = attributeOutcome(outcome({ observedAt: T2 }), delivered, label(['m1']));
    expect(got.status).toBe('linked');
    expect(got.creditedIds).toEqual(['m1']);
    const before = attributeOutcome(outcome({ observedAt: T0 }), delivered, label(['m1']));
    expect(before).toMatchObject({ status: 'unknown', candidateIds: ['m1'], reason: 'delivery-unconfirmed' });
  });

  it('does not credit an id whose only confirmed delivery came after the outcome', () => {
    const delivered = deliveries([T0, [id('m1', 'emitted')]], [T3, [id('m1', 'confirmed')]]);
    const got = attributeOutcome(outcome({ observedAt: T2 }), delivered, label(['m1']));
    expect(got).toMatchObject({ status: 'unknown', creditedIds: [], candidateIds: ['m1'] });
  });

  it('is unknown when the signal is unknown', () => {
    const delivered = deliveries([T0, [id('m1', 'confirmed')]]);
    const got = attributeOutcome(outcome({ signal: 'unknown' }), delivered, label(['m1']));
    expect(got).toMatchObject({ status: 'unknown', creditedIds: [], reason: 'signal-unknown' });
  });

  it('is unknown when it is not known whether the memory was applied', () => {
    const delivered = deliveries([T0, [id('m1', 'confirmed')]]);
    const got = attributeOutcome(outcome(), delivered, label(['m1'], 'unknown'));
    expect(got).toMatchObject({ status: 'unknown', creditedIds: [], reason: 'application-unknown' });
  });

  it('never lets one session evidence credit another session outcome', () => {
    const delivered = deliveries([T0, [id('m1', 'confirmed')]]);
    const got = attributeOutcome(outcome({ sessionId: 'sess-b' }), delivered, label(['m1']));
    expect(got).toMatchObject({ status: 'unknown', creditedIds: [], reason: 'other-session' });
  });

  it('never lets one tenant evidence credit another tenant outcome that names the same session', () => {
    const delivered = deliveries([T0, [id('m1', 'confirmed')]]);
    const got = attributeOutcome(outcome({ tenantId: 'tenant-b' }), delivered, label(['m1']));
    expect(got).toEqual({
      status: 'unknown',
      creditedIds: [],
      candidateIds: [],
      dropped: [],
      reason: 'other-tenant',
    });
  });

  it('credits nothing and drops nothing when the delivery evidence names a gap', () => {
    const ledgerOff: DeliveryEvidence = { ...deliveries(), gaps: ['no-ledger-rows'] };
    expect(attributeOutcome(outcome(), ledgerOff, label(['m1']))).toEqual({
      status: 'unknown',
      creditedIds: [],
      candidateIds: [],
      dropped: [],
      reason: 'no-delivery-evidence',
    });
    const noTable: DeliveryEvidence = { ...deliveries([T0, [id('m1', 'confirmed')]]), gaps: ['no-ledger-table'] };
    expect(attributeOutcome(outcome(), noTable, label(['m1']))).toMatchObject({
      creditedIds: [],
      dropped: [],
      reason: 'no-delivery-evidence',
    });
  });

  it('is unknown when the outcome time is not a time', () => {
    const delivered = deliveries([T0, [id('m1', 'confirmed')]]);
    const got = attributeOutcome(outcome({ observedAt: 'yesterday' }), delivered, label(['m1']));
    expect(got).toMatchObject({ status: 'unknown', creditedIds: [], reason: 'observed-at-invalid' });
  });

  it('is unknown when the outcome time names no zone, whatever the host zone is', () => {
    const delivered = deliveries([T0, [id('m1', 'confirmed')]]);
    for (const observedAt of ['2026-11-01 11:00', '2026-11-01T11:00', '2026-11-01T11:00:00.000', '2026-11-01']) {
      const got = attributeOutcome(outcome({ observedAt }), delivered, label(['m1']));
      expect(got).toMatchObject({ status: 'unknown', creditedIds: [], reason: 'observed-at-invalid' });
    }
  });

  it('is unknown when the outcome time is written in a form that is refused', () => {
    const delivered = deliveries([T0, [id('m1', 'confirmed')]]);
    for (const observedAt of ['2026-11-01 11:00Z', '2026-11-01T11:00+0100', '2026-11-01T11:00z']) {
      const got = attributeOutcome(outcome({ observedAt }), delivered, label(['m1']));
      expect(got).toMatchObject({ status: 'unknown', creditedIds: [], reason: 'observed-at-invalid' });
    }
  });

  it('is unknown when the outcome time names a date or an hour that does not exist', () => {
    const delivered = deliveries([T0, [id('m1', 'confirmed')]]);
    const invalid = ['2026-02-30T00:00Z', '2026-11-01T24:30Z', '2026-11-01T24:00Z', '2026-04-31T12:00:00+02:00'];
    for (const observedAt of invalid) {
      const got = attributeOutcome(outcome({ observedAt }), delivered, label(['m1']));
      expect(got).toMatchObject({ status: 'unknown', creditedIds: [], reason: 'observed-at-invalid' });
    }
  });

  it('reads an outcome time with an offset or without seconds as the instant it names', () => {
    const delivered = deliveries([T0, [id('m1', 'confirmed')]]);
    for (const observedAt of ['2026-10-01T02:02:00+02:00', '2026-10-01T00:02Z', '2026-10-01T00:02:00Z']) {
      const got = attributeOutcome(outcome({ observedAt }), delivered, label(['m1']));
      expect(got).toMatchObject({ status: 'linked', creditedIds: ['m1'] });
    }
  });

  it('lists a repeated label id once', () => {
    const delivered = deliveries([T0, [id('m1', 'confirmed')]]);
    expect(attributeOutcome(outcome(), delivered, label(['m1', 'm1'])).creditedIds).toEqual(['m1']);
  });
});
