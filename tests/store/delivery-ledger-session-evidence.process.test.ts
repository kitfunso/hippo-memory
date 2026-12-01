import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bookSessionEvidence, type SessionEvidence } from '../../src/api/session-links.js';
import { DatabaseSync } from 'node:sqlite';
import { closeHippoDb, getHippoDbPath, openHippoDb } from '../../src/db/index.js';
import { DELIVERY_LEDGER_VERSION } from '../../src/base/session/delivery.js';
import { assembleDeliveryEvidence, type DeliveryEventRecord } from '../../src/base/session/delivery-evidence.js';
import { readDeliveryEvidence } from '../../src/store/sqlite/ledger/delivery-evidence.js';
import { blockHash } from '../../src/base/util/token-text.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { dir, event, row, useExitReaderStore, write } from '../_helpers/delivery-exit-reader.js';

useExitReaderStore();

const BLOCK_A = blockHash('the block hippo sent first');
const BLOCK_B = blockHash('the block hippo sent second');
const REF_1 = 'github://acme/api/pull/1';
const REF_2 = 'github://ghe.example.com/acme/api/pull/2';

let stderr: string[];

beforeEach(() => {
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ deliveryLedger: { enabled: true } }));
  stderr = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface EvidenceRow {
  id: number;
  event_type: string;
  turn_seq: number | null;
  duplicate_of: number | null;
  artifact_ref: string | null;
  confirms_event_id: number | null;
  ledger_version: number;
  surface: string;
  block_state: string;
  session_state: string;
  prompt_hash: string | null;
  query_hash: string | null;
  host_turn_id: string | null;
  project_hash: string | null;
  static_hash: string | null;
  recall_hash: string | null;
  emitted_hash: string | null;
}

function withLedger<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(getHippoDbPath(dir));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function evidenceRows(session = 's1'): EvidenceRow[] {
  const db = openHippoDb(dir);
  try {
    // SAFETY: the SELECT names exactly EvidenceRow's columns.
    return db
      .prepare(
        `SELECT id, event_type, turn_seq, duplicate_of, artifact_ref, confirms_event_id, ledger_version, surface,
           block_state, session_state, prompt_hash, query_hash, host_turn_id, project_hash, static_hash, recall_hash,
           emitted_hash
         FROM delivery_events WHERE session_id = ? AND event_type IN ('session-link', 'delivery-confirm')
         ORDER BY id`,
      )
      .all(session) as EvidenceRow[];
  } finally {
    closeHippoDb(db);
  }
}

const book = (evidence: SessionEvidence, session = 's1', ctx = apiCtx(dir)) =>
  bookSessionEvidence(ctx, { sessionId: session, runtime: 'claude-code' }, evidence);

let sentTick = 0;

const sent = (session: string, emittedHash: string | null, over: Parameters<typeof event>[1] = {}) => {
  sentTick += 1;
  const ts = new Date(Date.now() - 3_600_000 + sentTick * 10_000).toISOString();
  return write(event(session, { ts, emittedHash, candidates: [row(`m-${emittedHash ?? 'none'}`)], ...over }));
};

describe('bookSessionEvidence', () => {
  it('books one session-link row per pull request, and a replay adds only duplicate rows', async () => {
    expect((await book({ links: [REF_1, REF_2] })).linksBooked).toBe(2);
    const first = evidenceRows();
    expect(first.map((r) => [r.event_type, r.turn_seq, r.duplicate_of, r.artifact_ref])).toEqual([
      ['session-link', 1, null, REF_1],
      ['session-link', 2, null, REF_2],
    ]);
    expect(first.every((r) => r.ledger_version === DELIVERY_LEDGER_VERSION)).toBe(true);
    expect(DELIVERY_LEDGER_VERSION).toBe(5);
    expect(first.map((r) => [r.surface, r.block_state, r.session_state])).toEqual([
      ['hook', 'empty', 'payload'],
      ['hook', 'empty', 'payload'],
    ]);

    expect((await book({ links: [REF_2, REF_1] })).linksBooked).toBe(0);
    const replay = evidenceRows().slice(2);
    expect(replay.map((r) => [r.turn_seq, r.duplicate_of, r.artifact_ref])).toEqual([
      [null, first[1].id, REF_2],
      [null, first[0].id, REF_1],
    ]);
    expect(stderr.join('')).not.toContain('a ledger write failed');
  });

  it('a seen hash confirms only the row of this session that sent that block', async () => {
    sent('s2', BLOCK_B);
    sent('s1', BLOCK_B, { tenantId: 'other' });
    sent('s1', BLOCK_A);
    const b = sent('s1', BLOCK_B);
    sent('s1', null);
    const booked = await book({ links: [], seen: [BLOCK_B] });
    expect(booked.confirmed).toBe(1);
    expect(evidenceRows().map((r) => [r.event_type, r.confirms_event_id, r.turn_seq])).toEqual([
      ['delivery-confirm', b, 1],
    ]);
    expect(evidenceRows('s2')).toEqual([]);
  });

  it('a seen hash equal to two emitted rows confirms the oldest one only', async () => {
    const older = sent('s1', BLOCK_A);
    const newer = sent('s1', BLOCK_A);
    expect((await book({ links: [], seen: [BLOCK_A] })).confirmed).toBe(1);
    expect(evidenceRows().map((r) => r.confirms_event_id)).toEqual([older]);

    expect((await book({ links: [], seen: [BLOCK_A, BLOCK_A, BLOCK_A] })).confirmed).toBe(1);
    expect(evidenceRows().map((r) => [r.confirms_event_id, r.duplicate_of === null])).toEqual([
      [older, true],
      [older, false],
      [newer, true],
    ]);
  });

  it('stores only the ref or the confirmed row id, never prompt, block or query text', async () => {
    sent('s1', BLOCK_A);
    await book({ links: [REF_1], seen: [BLOCK_A] });
    const rows = evidenceRows();
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect([r.prompt_hash, r.query_hash, r.host_turn_id, r.project_hash, r.static_hash, r.recall_hash]).toEqual([
        null,
        null,
        null,
        null,
        null,
        null,
      ]);
      expect(r.emitted_hash).toBeNull();
    }
    const candidates = withLedger((db) =>
      db
        .prepare(`SELECT COUNT(*) AS n FROM delivery_candidates WHERE event_id IN (${rows.map((r) => r.id).join(',')})`)
        .get(),
    );
    expect(candidates).toEqual({ n: 0 });
  });

  it('books nothing when the delivery ledger is off, and says so with the counts', async () => {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({}));
    sent('s1', BLOCK_A);
    const booked = await book({ links: [REF_1], seen: [BLOCK_A] });
    expect(booked).toEqual({
      linksBooked: 0,
      confirmed: 0,
      warnings: [],
      line: 'skip session evidence: no delivery ledger is on for this store (1 links, 1 seen blocks)',
    });
    expect(evidenceRows()).toEqual([]);
  });

  it("books nothing and says so with the counts when the store's ledger has no evidence methods", async () => {
    sent('s1', BLOCK_A);
    const ctx = apiCtx(dir);
    const { emittedBlocks: _read, recordEvidence: _write, ...bare } = ctx.store.ledger;
    const reach = { ...ctx.reach!, ledger: { ...ctx.reach!.ledger!, ledger: bare } };
    const booked = await book({ links: [REF_1], seen: [BLOCK_A] }, 's1', { ...ctx, reach });
    expect(booked).toEqual({
      linksBooked: 0,
      confirmed: 0,
      warnings: [],
      line: "skip session evidence: this store's ledger books no evidence rows (1 links, 1 seen blocks)",
    });
    expect(evidenceRows()).toEqual([]);
  });

  it('stamps each row with the runtime of the session it books for', async () => {
    sent('s1', BLOCK_A);
    await bookSessionEvidence(apiCtx(dir), { sessionId: 's1', runtime: 'codex' }, { links: [REF_1], seen: [BLOCK_A] });
    // SAFETY: the SELECT names runtime alone.
    const rows = withLedger((db) =>
      db
        .prepare(
          `SELECT runtime FROM delivery_events WHERE event_type IN ('session-link', 'delivery-confirm') ORDER BY id`,
        )
        .all(),
    ) as Array<{ runtime: string }>;
    expect(rows.map((r) => r.runtime)).toEqual(['codex', 'codex']);
  });

  it('prunes rows past the retention window on an evidence-only write', async () => {
    const old = withLedger((db) =>
      Number(
        db
          .prepare(
            `INSERT INTO delivery_events (ts, ledger_version, tenant_id, runtime, event_type, surface, store_hash,
               write_store, session_id, session_state, block_state)
             VALUES ('2020-01-01T00:00:00.000Z', 4, 'default', 'claude-code', 'prompt-submit', 'hook', 'h', 'local',
               's0', 'payload', 'sent')`,
          )
          .run().lastInsertRowid,
      ),
    );
    expect((await book({ links: [REF_1] })).linksBooked).toBe(1);
    const left = withLedger((db) => db.prepare('SELECT id FROM delivery_events WHERE id = ?').all(old));
    expect(left).toEqual([]);
    expect(evidenceRows().map((r) => r.artifact_ref)).toEqual([REF_1]);
  });

  it('warns once with the session id and row count when the transcript shows no block the session was sent', async () => {
    sent('s1', BLOCK_A);
    sent('s1', BLOCK_B);
    const booked = await book({ links: [REF_1], seen: [] });
    expect(booked.confirmed).toBe(0);
    expect(booked.linksBooked).toBe(1);
    const warns = stderr.filter((l) => l.includes('warn: session evidence:'));
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('session s1 has 2 ledger rows that sent a block but its transcript shows none');
    expect(booked.warnings).toEqual([
      'session evidence: session s1 has 2 ledger rows that sent a block but its transcript shows none',
    ]);
    expect(evidenceRows().map((r) => r.event_type)).toEqual(['session-link']);
  });

  it('logs a failed write with its error class and resolves', async () => {
    sent('s1', BLOCK_A);
    withLedger((db) =>
      db.exec(
        `CREATE TRIGGER no_evidence BEFORE INSERT ON delivery_events WHEN NEW.event_type = 'delivery-confirm'
         BEGIN SELECT RAISE(ABORT, 'refused'); END`,
      ),
    );
    const booked = await book({ links: [REF_1], seen: [BLOCK_A] });
    expect(booked).toMatchObject({ linksBooked: 1, confirmed: 0 });
    const warns = stderr.filter((l) => l.includes('session evidence: a ledger write failed'));
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatch(/errorClass=\w+/);
    expect(booked.warnings).toEqual([
      expect.stringMatching(/^session evidence: a ledger write failed: errorClass=\w+/),
    ]);
  });
});

describe('readDeliveryEvidence with session evidence rows', () => {
  it('reads delivery-confirm rows as confirmations and session-link rows as links, and neither as a turn', async () => {
    const a = sent('s1', BLOCK_A);
    const b = sent('s1', BLOCK_B);
    await book({ links: [REF_1], seen: [BLOCK_A] });
    const got = withLedger((db) => readDeliveryEvidence(db, 'default', 's1'));
    expect(got.turns.map((t) => [t.eventType, t.ids.map((i) => [i.memoryId, i.confirmation, i.eventId])])).toEqual([
      ['prompt-submit', [[`m-${BLOCK_A}`, 'confirmed', a]]],
      ['prompt-submit', [[`m-${BLOCK_B}`, 'emitted', b]]],
    ]);
    expect(got.links.map((l) => l.artifactRef)).toEqual([REF_1]);
    expect(got.gaps).toEqual([]);
  });

  it('a session with only link rows has no turn and names the no-ledger-rows gap', async () => {
    await book({ links: [REF_1] });
    const got = withLedger((db) => readDeliveryEvidence(db, 'default', 's1'));
    expect([got.turns, got.links.length, got.gaps]).toEqual([[], 1, ['no-ledger-rows']]);
  });

  it('a session with only confirm rows has no turn and names the no-ledger-rows gap', () => {
    const other = sent('s0', BLOCK_A);
    write(
      event('s1', { eventType: 'delivery-confirm', blockState: 'empty', confirmsEventId: other, emittedHash: null }),
    );
    const got = withLedger((db) => readDeliveryEvidence(db, 'default', 's1'));
    expect([got.turns, got.toolFailures, got.subagentEvents, got.gaps]).toEqual([[], [], 0, ['no-ledger-rows']]);
  });

  it('assembles confirm and link rows passed as events as neither turns nor ledger rows', () => {
    const evidenceRow = (id: number, eventType: 'session-link' | 'delivery-confirm'): DeliveryEventRecord => ({
      id,
      ts: `2026-10-01T00:00:0${id}.000Z`,
      eventType,
      blockState: 'empty',
      sessionState: 'payload',
      duplicateOf: null,
      toolUseId: null,
      failureId: null,
    });
    const got = assembleDeliveryEvidence(
      { tenantId: 'default', sessionId: 's1' },
      [evidenceRow(1, 'session-link'), evidenceRow(2, 'delivery-confirm')],
      [],
    );
    expect([got.turns, got.subagentEvents, got.gaps]).toEqual([[], 0, ['no-ledger-rows']]);
  });

  it('gives each id the event id of the row it was kept from, a duplicate included', () => {
    const base = Date.parse('2026-10-01T00:00:00.000Z');
    const promptHash = 'cccccccccccccccc';
    const numbered = write(
      event('s1', {
        promptHash,
        ts: new Date(base).toISOString(),
        candidates: [row('m-reused', { outcome: 'reused' })],
      }),
    );
    const duplicate = write(
      event('s1', { promptHash, ts: new Date(base + 1000).toISOString(), candidates: [row('m-dup')] }),
    );
    const got = withLedger((db) => readDeliveryEvidence(db, 'default', 's1'));
    expect(got.turns.map((t) => t.eventId)).toEqual([numbered]);
    expect(got.turns[0]?.ids.map((i) => [i.memoryId, i.eventId])).toEqual([
      ['m-reused', numbered],
      ['m-dup', duplicate],
    ]);
  });
});

describe('assembleDeliveryEvidence options', () => {
  const session = { tenantId: 'default', sessionId: 's1' };
  const turn = (id: number): DeliveryEventRecord => ({
    id,
    ts: `2026-10-01T00:00:0${id}.000Z`,
    eventType: 'prompt-submit',
    blockState: 'sent',
    sessionState: 'payload',
    duplicateOf: null,
    toolUseId: null,
    failureId: null,
  });
  const candidates = [{ eventId: 1, memoryId: 'm1', sourceStore: 'local' as const, outcome: 'emitted' as const }];
  const link = { eventId: 9, ts: '2026-10-01T00:00:09.000Z', artifactRef: REF_1 };

  it('takes confirms and links by name, each on its own', () => {
    const confirmedOnly = assembleDeliveryEvidence(session, [turn(1)], candidates, { confirms: [1] });
    expect(confirmedOnly.turns[0]?.ids[0]?.confirmation).toBe('confirmed');
    expect(confirmedOnly.links).toEqual([]);
    const linksOnly = assembleDeliveryEvidence(session, [turn(1)], candidates, { links: [link] });
    expect(linksOnly.turns[0]?.ids[0]?.confirmation).toBe('emitted');
    expect(linksOnly.links).toEqual([link]);
    expect(assembleDeliveryEvidence(session, [turn(1)], candidates).links).toEqual([]);
  });
});
