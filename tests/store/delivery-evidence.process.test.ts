import { describe, it, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { getHippoDbPath } from '../../src/db/index.js';
import {
  assembleDeliveryEvidence,
  type DeliveryCandidateRecord,
  type DeliveryEventRecord,
} from '../../src/base/session/delivery-evidence.js';
import { attributeOutcome, type OutcomeEvidence } from '../../src/base/session/outcome-evidence.js';
import {
  readDeliveryEvidence,
  type BetterSqliteReadHandle,
  type LedgerReadHandle,
} from '../../src/store/sqlite/ledger/delivery-evidence.js';
import { dir, event, row, useExitReaderStore, write } from '../_helpers/delivery-exit-reader.js';

useExitReaderStore();

function openLedger(): DatabaseSync {
  return new DatabaseSync(getHippoDbPath(dir));
}

function readSession(session: string, tenant = 'default') {
  const db = openLedger();
  try {
    return readDeliveryEvidence(db, tenant, session);
  } finally {
    db.close();
  }
}

const count = (db: DatabaseSync, sql: string): number => Number(Object.values(db.prepare(sql).get() ?? {})[0]);

describe('readDeliveryEvidence', () => {
  it('lists the emitted and reused ids of a turn and leaves the rejected ones out', () => {
    const turn = write(
      event('s1', {
        candidates: [
          row('m-emitted'),
          row('m-reused', { outcome: 'reused' }),
          row('m-rejected', { outcome: 'rejected', reason: 'budget', stage: 'budget' }),
        ],
      }),
    );
    const got = readSession('s1');
    expect(got.turns).toHaveLength(1);
    const deliveredAt = got.turns[0]?.ts;
    expect(got.turns[0]?.ids).toEqual([
      {
        memoryId: 'm-emitted',
        outcome: 'emitted',
        sourceStore: 'local',
        confirmation: 'emitted',
        eventId: turn,
        deliveredAt,
      },
      {
        memoryId: 'm-reused',
        outcome: 'reused',
        sourceStore: 'local',
        confirmation: 'emitted',
        eventId: turn,
        deliveredAt,
      },
    ]);
    expect(got.gaps).toEqual([]);
  });

  it('never shows another tenant or another session the rows of this one', () => {
    write(event('s1', { tenantId: 'other', candidates: [row('theirs')] }));
    write(event('s2', { candidates: [row('elsewhere')] }));
    const mine = write(event('s1', { candidates: [row('mine')] }));
    const got = readSession('s1');
    expect(got.turns.map((t) => t.eventId)).toEqual([mine]);
    expect(got.turns[0]?.ids.map((i) => i.memoryId)).toEqual(['mine']);
    expect(readSession('s1', 'other').turns[0]?.ids.map((i) => i.memoryId)).toEqual(['theirs']);
    expect([got.tenantId, readSession('s1', 'other').tenantId]).toEqual(['default', 'other']);
  });

  it('folds a row the writer marked as a duplicate into its numbered turn, never a turn of its own', () => {
    const base = Date.parse('2026-10-01T00:00:00.000Z');
    const first = write(event('s1', { promptHash: 'aaaaaaaaaaaaaaaa', ts: new Date(base).toISOString() }));
    write(event('s1', { promptHash: 'aaaaaaaaaaaaaaaa', ts: new Date(base + 1000).toISOString() }));
    const db = openLedger();
    try {
      expect(count(db, 'SELECT COUNT(*) FROM delivery_events WHERE duplicate_of IS NOT NULL')).toBe(1);
    } finally {
      db.close();
    }
    expect(readSession('s1').turns.map((t) => t.eventId)).toEqual([first]);
  });

  it('reads a numbered row that reused an id and its duplicate that emitted it as one turn that emitted it', () => {
    const base = Date.parse('2026-10-01T00:00:00.000Z');
    const promptHash = 'bbbbbbbbbbbbbbbb';
    const numbered = write(
      event('s1', {
        promptHash,
        ts: new Date(base).toISOString(),
        blockState: 'reused',
        candidates: [row('m1', { outcome: 'reused' })],
      }),
    );
    const duplicate = write(
      event('s1', { promptHash, ts: new Date(base + 500).toISOString(), candidates: [row('m1')] }),
    );
    const got = readSession('s1');
    expect(got.turns.map((t) => t.eventId)).toEqual([numbered]);
    expect(got.turns[0]?.ids).toEqual([
      {
        memoryId: 'm1',
        outcome: 'emitted',
        sourceStore: 'local',
        confirmation: 'emitted',
        eventId: duplicate,
        deliveredAt: new Date(base + 500).toISOString(),
      },
    ]);
  });

  it('lists each id once per turn: emitted on the row or any duplicate, else reused', () => {
    const base = Date.parse('2026-10-01T00:00:00.000Z');
    const promptHash = 'cccccccccccccccc';
    write(
      event('s1', {
        promptHash,
        ts: new Date(base).toISOString(),
        candidates: [row('m-a'), row('m-b', { outcome: 'reused' })],
      }),
    );
    write(
      event('s1', {
        promptHash,
        ts: new Date(base + 500).toISOString(),
        candidates: [row('m-a', { outcome: 'reused' }), row('m-b', { outcome: 'reused' }), row('m-c')],
      }),
    );
    const got = readSession('s1');
    expect(got.turns).toHaveLength(1);
    expect(got.turns[0]?.ids.map((i) => [i.memoryId, i.outcome])).toEqual([
      ['m-a', 'emitted'],
      ['m-b', 'reused'],
      ['m-c', 'emitted'],
    ]);
  });

  it('keeps sub-agent rows out of the turns and counts them', () => {
    const main = write(event('s1', { candidates: [row('main-memory')] }));
    write(event('s1', { sessionState: 'subagent', candidates: [row('sub-memory')] }));
    const got = readSession('s1');
    expect(got.turns.map((t) => t.eventId)).toEqual([main]);
    expect(got.turns.flatMap((t) => t.ids.map((i) => i.memoryId))).toEqual(['main-memory']);
    expect(got.subagentEvents).toBe(1);
  });

  it('returns interleaved event types in ts then id order, not per-type turn order', () => {
    const at = (s: number) => new Date(Date.parse('2026-10-01T00:00:00.000Z') + s * 1000).toISOString();
    const id1 = write(event('s1', { eventType: 'context', surface: 'context', ts: at(50) }));
    const id2 = write(event('s1', { eventType: 'prompt-submit', ts: at(10) }));
    const id3 = write(event('s1', { eventType: 'prompt-submit', ts: at(30) }));
    const id4 = write(event('s1', { eventType: 'context', surface: 'context', ts: at(20) }));
    const got = readSession('s1');
    expect(got.turns.map((t) => t.eventId)).toEqual([id2, id4, id3, id1]);
    expect(got.turns.map((t) => t.ts)).toEqual([at(10), at(20), at(30), at(50)]);
    expect(got.turns.map((t) => t.eventType)).toEqual(['prompt-submit', 'context', 'prompt-submit', 'context']);
  });

  it('names a gap when the ledger holds no row for the session or has no table, and does not throw', () => {
    expect(readSession('nobody')).toMatchObject({ sessionId: 'nobody', turns: [], gaps: ['no-ledger-rows'] });
    const bare = new DatabaseSync(':memory:');
    try {
      expect(readDeliveryEvidence(bare, 'default', 's1')).toEqual({
        tenantId: 'default',
        sessionId: 's1',
        turns: [],
        toolFailures: [],
        links: [],
        subagentEvents: 0,
        gaps: ['no-ledger-table'],
      });
    } finally {
      bare.close();
    }
  });

  it('changes nothing in the store, a row older than the retention window included', () => {
    const current = write(event('s1', { candidates: [row('m1')] }));
    const old = write(event('s1', { ts: '2020-01-01T00:00:00.000Z' }));
    const db = openLedger();
    try {
      const before = count(db, 'SELECT total_changes()');
      const got = readDeliveryEvidence(db, 'default', 's1');
      expect(count(db, 'SELECT total_changes()')).toBe(before);
      expect(count(db, 'SELECT COUNT(*) FROM delivery_events')).toBe(2);
      expect(got.turns.map((t) => t.eventId)).toEqual([old, current]);
    } finally {
      db.close();
    }
  });

  it('runs its selects inside one read snapshot', () => {
    write(event('s1', { candidates: [row('m1')] }));
    const real = openLedger();
    const seen: Array<{ sql: string; inTransaction: boolean }> = [];
    const spied: LedgerReadHandle = {
      prepare: (sql) => ({
        all: (...params: string[]) => {
          seen.push({ sql, inTransaction: real.isTransaction });
          return real.prepare(sql).all(...params);
        },
      }),
      exec: (sql) => real.exec(sql),
      get isTransaction() {
        return real.isTransaction;
      },
    };
    try {
      readDeliveryEvidence(spied, 'default', 's1');
      const events = seen.find((s) => /FROM delivery_events\s+WHERE/.test(s.sql));
      const candidates = seen.find((s) => /FROM delivery_candidates/.test(s.sql));
      expect(events?.inTransaction).toBe(true);
      expect(candidates?.inTransaction).toBe(true);
      expect(real.isTransaction).toBe(false);
    } finally {
      real.close();
    }
  });

  it('reads inside one snapshot through a handle that reports inTransaction, as better-sqlite3 does', () => {
    write(event('s1', { candidates: [row('m1')] }));
    const real = openLedger();
    const seen: boolean[] = [];
    const spied: BetterSqliteReadHandle = {
      prepare: (sql) => ({
        all: (...params: string[]) => {
          seen.push(real.isTransaction);
          return real.prepare(sql).all(...params);
        },
      }),
      exec: (sql) => real.exec(sql),
      get inTransaction() {
        return real.isTransaction;
      },
    };
    try {
      expect(readDeliveryEvidence(spied, 'default', 's1').turns).toHaveLength(1);
      expect(seen.length).toBeGreaterThan(2);
      expect(seen.every(Boolean)).toBe(true);
      expect(real.isTransaction).toBe(false);
    } finally {
      real.close();
    }
  });

  it('lists tool failures with their failure id apart from the turns', () => {
    const turn = write(event('s1', { candidates: [row('m1')] }));
    const failure = write(
      event('s1', { eventType: 'tool-failure', blockState: 'empty', toolUseId: 'tu-1', failureId: 12 }),
    );
    const got = readSession('s1');
    expect(got.turns.map((t) => t.eventId)).toEqual([turn]);
    expect(got.toolFailures).toEqual([{ eventId: failure, ts: expect.any(String), failureId: 12, toolUseId: 'tu-1' }]);
  });

  it('reads a store from before the tool call columns and lists no tool failure', () => {
    const turn = write(event('s1', { candidates: [row('m1')] }));
    const db = openLedger();
    try {
      db.exec('DROP INDEX idx_delivery_events_tool_call');
      db.exec('ALTER TABLE delivery_events DROP COLUMN tool_use_id');
      db.exec('ALTER TABLE delivery_events DROP COLUMN failure_id');
      const names = db
        .prepare('PRAGMA table_info(delivery_events)')
        .all()
        .map((c) => c.name);
      expect(names).not.toContain('tool_use_id');
      expect(names).not.toContain('failure_id');
      const got = readDeliveryEvidence(db, 'default', 's1');
      expect(got.turns.map((t) => t.eventId)).toEqual([turn]);
      expect(got.turns[0]?.ids.map((i) => i.memoryId)).toEqual(['m1']);
      expect(got.toolFailures).toEqual([]);
      expect(got.gaps).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('gives attributeOutcome no delivery evidence for a session the ledger holds no row for', () => {
    const verdict = attributeOutcome(
      {
        subjectRef: 'github://github.com/acme/app/pull/7',
        tenantId: 'default',
        sessionId: 'nobody',
        signal: 'resolved-check',
        source: 'ci',
        rule: 'check-passed',
        observedAt: '2099-01-01T00:00:00.000Z',
        evidenceRef: null,
        reverses: null,
      },
      readSession('nobody'),
      { memoryIds: ['m1'], application: 'observed' },
    );
    expect(verdict).toMatchObject({ status: 'unknown', dropped: [], reason: 'no-delivery-evidence' });
  });

  it('gives attributeOutcome nothing to credit while every id is only emitted', () => {
    write(event('s1', { candidates: [row('m1')] }));
    const verdict = attributeOutcome(
      {
        subjectRef: 'github://github.com/acme/app/pull/7',
        tenantId: 'default',
        sessionId: 's1',
        signal: 'resolved-check',
        source: 'ci',
        rule: 'check-passed',
        observedAt: '2099-01-01T00:00:00.000Z',
        evidenceRef: null,
        reverses: null,
      },
      readSession('s1'),
      { memoryIds: ['m1'], application: 'observed' },
    );
    expect(verdict).toMatchObject({ status: 'unknown', creditedIds: [], candidateIds: ['m1'] });
  });
});

describe('assembleDeliveryEvidence', () => {
  const events: DeliveryEventRecord[] = [1, 2].map((id) => ({
    id,
    ts: `2026-10-01T00:00:0${id}.000Z`,
    eventType: 'prompt-submit',
    blockState: 'sent',
    sessionState: 'payload',
    duplicateOf: null,
    toolUseId: null,
    failureId: null,
  }));
  const candidate = (eventId: number, memoryId: string, outcome: 'emitted' | 'reused'): DeliveryCandidateRecord => ({
    eventId,
    memoryId,
    sourceStore: 'local',
    outcome,
  });
  const resolvedAt = (observedAt: string): OutcomeEvidence => ({
    subjectRef: 'github://github.com/acme/app/pull/7',
    tenantId: 'default',
    sessionId: 's1',
    signal: 'resolved-check',
    source: 'ci',
    rule: 'check-passed',
    observedAt,
    evidenceRef: null,
    reverses: null,
  });
  const T1 = events[0]!.ts;
  const T2 = events[1]!.ts;

  it('confirms the emitted ids of a confirmed event and leaves a reused id emitted', () => {
    const got = assembleDeliveryEvidence(
      { tenantId: 'default', sessionId: 's1' },
      events,
      [candidate(1, 'fresh', 'emitted'), candidate(1, 'again', 'reused'), candidate(2, 'later', 'emitted')],
      { confirms: [1] },
    );
    expect(got.turns[0]?.ids).toEqual([
      {
        memoryId: 'fresh',
        outcome: 'emitted',
        sourceStore: 'local',
        confirmation: 'confirmed',
        eventId: 1,
        deliveredAt: T1,
      },
      {
        memoryId: 'again',
        outcome: 'reused',
        sourceStore: 'local',
        confirmation: 'emitted',
        eventId: 1,
        deliveredAt: T1,
      },
    ]);
    expect(got.turns[1]?.ids.map((i) => i.confirmation)).toEqual(['emitted']);
  });

  it('folds a duplicate row into its numbered turn and never makes it a turn', () => {
    const rows: DeliveryEventRecord[] = [
      { ...events[0]!, id: 1, blockState: 'reused' },
      { ...events[1]!, id: 2, duplicateOf: 1 },
      { ...events[1]!, id: 3 },
    ];
    const got = assembleDeliveryEvidence(
      { tenantId: 'default', sessionId: 's1' },
      rows,
      [
        candidate(1, 'shared', 'reused'),
        candidate(2, 'shared', 'emitted'),
        candidate(2, 'extra', 'reused'),
        candidate(3, 'next', 'emitted'),
      ],
      { confirms: [2] },
    );
    expect(got.turns.map((t) => t.eventId)).toEqual([1, 3]);
    expect(got.turns[0]?.ids).toEqual([
      {
        memoryId: 'shared',
        outcome: 'emitted',
        sourceStore: 'local',
        confirmation: 'confirmed',
        eventId: 2,
        deliveredAt: T2,
      },
      {
        memoryId: 'extra',
        outcome: 'reused',
        sourceStore: 'local',
        confirmation: 'emitted',
        eventId: 2,
        deliveredAt: T2,
      },
    ]);
    expect(got.turns[1]?.ids.map((i) => i.confirmation)).toEqual(['emitted']);
    expect(got.gaps).toEqual([]);
  });

  it('does not let a confirm on the numbered row confirm an id only a duplicate emitted', () => {
    const rows: DeliveryEventRecord[] = [
      { ...events[0]!, id: 1 },
      { ...events[1]!, id: 2, duplicateOf: 1 },
    ];
    const got = assembleDeliveryEvidence(
      { tenantId: 'default', sessionId: 's1' },
      rows,
      [candidate(1, 'own', 'emitted'), candidate(2, 'dup-only', 'emitted')],
      { confirms: [1] },
    );
    expect(got.turns[0]?.ids.map((i) => [i.memoryId, i.confirmation])).toEqual([
      ['own', 'confirmed'],
      ['dup-only', 'emitted'],
    ]);
  });

  it('confirms through a duplicate row only the ids that row emitted', () => {
    const rows: DeliveryEventRecord[] = [
      { ...events[0]!, id: 1 },
      { ...events[1]!, id: 2, duplicateOf: 1 },
    ];
    const got = assembleDeliveryEvidence(
      { tenantId: 'default', sessionId: 's1' },
      rows,
      [
        candidate(1, 'own', 'emitted'),
        candidate(1, 'again', 'emitted'),
        candidate(1, 'both', 'emitted'),
        candidate(2, 'dup-only', 'emitted'),
        candidate(2, 'again', 'reused'),
        candidate(2, 'both', 'emitted'),
      ],
      { confirms: [2] },
    );
    expect(got.turns[0]?.ids.map((i) => [i.memoryId, i.confirmation, i.deliveredAt])).toEqual([
      ['own', 'emitted', T1],
      ['again', 'emitted', T1],
      ['both', 'confirmed', T2],
      ['dup-only', 'confirmed', T2],
    ]);
  });

  it('stamps each id with the ts of the row it was kept from', () => {
    const rows: DeliveryEventRecord[] = [
      { ...events[0]!, id: 1 },
      { ...events[1]!, id: 2, duplicateOf: 1 },
    ];
    const got = assembleDeliveryEvidence({ tenantId: 'default', sessionId: 's1' }, rows, [
      candidate(1, 'first', 'emitted'),
      candidate(1, 'both', 'reused'),
      candidate(1, 'again', 'reused'),
      candidate(2, 'second', 'emitted'),
      candidate(2, 'both', 'emitted'),
      candidate(2, 'again', 'reused'),
    ]);
    expect(got.turns[0]?.ids.map((i) => [i.memoryId, i.outcome, i.deliveredAt])).toEqual([
      ['first', 'emitted', T1],
      ['both', 'emitted', T2],
      ['again', 'reused', T1],
      ['second', 'emitted', T2],
    ]);
  });

  it('does not credit an id a duplicate row emitted after the outcome', () => {
    const rows: DeliveryEventRecord[] = [
      { ...events[0]!, id: 1, ts: '2026-11-01T00:00:00.000Z' },
      { ...events[1]!, id: 2, ts: '2026-11-01T00:00:01.500Z', duplicateOf: 1 },
    ];
    const got = assembleDeliveryEvidence(
      { tenantId: 'default', sessionId: 's1' },
      rows,
      [candidate(1, 'm1', 'emitted'), candidate(2, 'm2', 'emitted')],
      { confirms: [1, 2] },
    );
    expect(got.turns[0]?.ids.map((i) => i.deliveredAt)).toEqual([
      '2026-11-01T00:00:00.000Z',
      '2026-11-01T00:00:01.500Z',
    ]);
    const verdict = attributeOutcome(resolvedAt('2026-11-01T00:00:01.000Z'), got, {
      memoryIds: ['m1', 'm2'],
      application: 'observed',
    });
    expect(verdict).toMatchObject({
      status: 'linked',
      creditedIds: ['m1'],
      dropped: [{ memoryId: 'm2', reason: 'delivered-after-outcome' }],
    });
  });

  it('dates a confirmed id from the earliest row that confirmed it', () => {
    const numbered = '2026-11-01T00:00:00.000Z';
    const duplicate = '2026-11-01T00:00:02.000Z';
    const rows: DeliveryEventRecord[] = [
      { ...events[0]!, id: 1, ts: numbered },
      { ...events[1]!, id: 2, ts: duplicate, duplicateOf: 1 },
    ];
    const session = { tenantId: 'default', sessionId: 's1' };
    const both = [candidate(1, 'a', 'emitted'), candidate(2, 'a', 'emitted')];
    const dupOnly = assembleDeliveryEvidence(session, rows, both, { confirms: [2] });
    expect(dupOnly.turns[0]?.ids).toEqual([
      {
        memoryId: 'a',
        outcome: 'emitted',
        sourceStore: 'local',
        confirmation: 'confirmed',
        eventId: 2,
        deliveredAt: duplicate,
      },
    ]);
    const between = attributeOutcome(resolvedAt('2026-11-01T00:00:01.000Z'), dupOnly, {
      memoryIds: ['a'],
      application: 'observed',
    });
    expect(between).toMatchObject({
      status: 'unknown',
      creditedIds: [],
      reason: 'delivered-after-outcome',
      dropped: [{ memoryId: 'a', reason: 'delivered-after-outcome' }],
    });
    const after = attributeOutcome(resolvedAt('2026-11-01T00:00:03.000Z'), dupOnly, {
      memoryIds: ['a'],
      application: 'observed',
    });
    expect(after).toMatchObject({ status: 'linked', creditedIds: ['a'] });
    const bothConfirmed = assembleDeliveryEvidence(session, rows, both, { confirms: [1, 2] });
    expect(bothConfirmed.turns[0]?.ids.map((i) => [i.confirmation, i.deliveredAt])).toEqual([['confirmed', numbered]]);
  });

  it('keeps the source store of the row that confirmed an id emitted earlier from another store', () => {
    const rows: DeliveryEventRecord[] = [
      { ...events[0]!, id: 1 },
      { ...events[1]!, id: 2, duplicateOf: 1 },
    ];
    const got = assembleDeliveryEvidence(
      { tenantId: 'default', sessionId: 's1' },
      rows,
      [{ ...candidate(1, 'a', 'emitted'), sourceStore: 'global' }, candidate(2, 'a', 'emitted')],
      { confirms: [2] },
    );
    expect(got.turns[0]?.ids).toEqual([
      {
        memoryId: 'a',
        outcome: 'emitted',
        sourceStore: 'local',
        confirmation: 'confirmed',
        eventId: 2,
        deliveredAt: T2,
      },
    ]);
  });

  it('takes the failure id of a tool failure from its first duplicate that holds one', () => {
    const failure = (id: number, o: Partial<DeliveryEventRecord> = {}): DeliveryEventRecord => ({
      ...events[0]!,
      id,
      eventType: 'tool-failure',
      blockState: 'empty',
      toolUseId: 'tu-1',
      ...o,
    });
    const rows = [
      failure(1),
      failure(2, { duplicateOf: 1 }),
      failure(3, { duplicateOf: 1, failureId: 9 }),
      failure(4, { duplicateOf: 1, failureId: 11 }),
      failure(5, { failureId: 5 }),
      failure(6, { duplicateOf: 5, failureId: 7 }),
      failure(7),
    ];
    const got = assembleDeliveryEvidence({ tenantId: 'default', sessionId: 's1' }, rows, []);
    expect(got.toolFailures.map((f) => [f.eventId, f.failureId])).toEqual([
      [1, 9],
      [5, 5],
      [7, null],
    ]);
    expect(got.turns).toEqual([]);
  });

  it('leaves out the candidates of a duplicate whose original is not a turn', () => {
    const rows: DeliveryEventRecord[] = [
      { ...events[0]!, id: 1, sessionState: 'subagent' },
      { ...events[1]!, id: 2, duplicateOf: 1 },
      { ...events[1]!, id: 3, duplicateOf: 99 },
    ];
    const got = assembleDeliveryEvidence({ tenantId: 'default', sessionId: 's1' }, rows, [
      candidate(2, 'm1', 'emitted'),
      candidate(3, 'm2', 'emitted'),
    ]);
    expect(got.turns).toEqual([]);
    expect(got.subagentEvents).toBe(1);
  });

  it('carries the links it is given and lists none by default', () => {
    const link = { eventId: 3, ts: '2026-10-01T00:00:03.000Z', artifactRef: 'github://github.com/acme/app/pull/7' };
    expect(
      assembleDeliveryEvidence({ tenantId: 'default', sessionId: 's1' }, events, [], { links: [link] }).links,
    ).toEqual([link]);
    expect(assembleDeliveryEvidence({ tenantId: 'default', sessionId: 's1' }, events, []).links).toEqual([]);
  });
});
