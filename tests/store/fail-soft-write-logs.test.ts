import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { log, type LogFields } from '../../src/base/util/log.js';
import { writeDeliveryEventOnHandle } from '../../src/store/sqlite/ledger/delivery-ledger.js';
import { writeRecallTrace } from '../../src/store/sqlite/recall/recall-trace.js';
import type { DeliveryEventInput } from '../../src/base/session/delivery.js';
import { makeRoot } from '../_helpers/make-root.js';
import { arr, both, forAll, int, pick, str } from '../_helpers/property.js';

afterEach(() => vi.restoreAllMocks());

const refuseInserts = (table: string): string =>
  `CREATE TRIGGER refuse_${table} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, '${table} refused'); END;`;

const deliveryEvent = (o: Partial<DeliveryEventInput>): DeliveryEventInput => ({
  ts: '2026-10-01T00:00:00.000Z',
  tenantId: 'default',
  runtime: 'claude-code',
  eventType: 'prompt-submit',
  surface: 'hook',
  storeHash: 'store-hash',
  writeStore: 'local',
  projectHash: null,
  sessionId: 's1',
  sessionState: 'payload',
  hostTurnId: null,
  promptHash: null,
  promptLength: 5,
  queryHash: null,
  recallTraceId: null,
  blockState: 'sent',
  promptRecall: false,
  consideredCount: 1,
  filteredCount: 0,
  selectedCount: 1,
  emittedCount: 1,
  rejectedCount: 0,
  rejectedUnlisted: 0,
  sectionsShown: 0,
  sectionsDropped: 0,
  budgetTokens: 1000,
  selectedTokens: 10,
  injectedTokens: 10,
  staticHash: null,
  recallHash: null,
  emittedHash: null,
  elapsedMs: 1,
  candidates: [],
  ...o,
});

const carriesError = (fields: LogFields | undefined): boolean =>
  Boolean(fields?.['errorClass']) && Boolean(fields?.['stack']);

function errorLines(text: string): Array<LogFields | undefined> {
  return vi
    .mocked(log.error)
    .mock.calls.filter(([message]) => message.startsWith(text))
    .map(([, fields]) => fields);
}

describe('a store write that fails soft', () => {
  it('logs a delivery event it could not write through the logger with its error, and answers null', async () => {
    vi.spyOn(log, 'error').mockImplementation(() => undefined);
    const db = openHippoDb(makeRoot('ledger-refused'));
    try {
      db.exec(refuseInserts('delivery_events'));
      await forAll(192, 6, both(pick(['prompt-submit', 'pre-compact'] as const), int(0, 40)), ([eventType, tokens]) => {
        vi.mocked(log.error).mockClear();
        const id = writeDeliveryEventOnHandle(
          db,
          deliveryEvent({ sessionId: `s${tokens}`, eventType, injectedTokens: tokens }),
        );
        const lines = errorLines('delivery ledger write failed');
        const logged = id === null && lines.length === 1 && carriesError(lines[0]);
        expect(logged ? 'logged with its error' : 'left the logger').toBe('logged with its error');
      });
    } finally {
      closeHippoDb(db);
    }
  });

  it('logs a recall trace it could not write with the error class and stack, and answers null, for any trace', async () => {
    vi.spyOn(log, 'error').mockImplementation(() => undefined);
    const db = openHippoDb(makeRoot('trace-refused'));
    try {
      db.exec(refuseInserts('recall_traces'));
      const traces = both(
        both(str('deploy cache vault ', 1, 24), pick(['api', 'cli', 'context', 'mcp'] as const)),
        arr(int(0, 9), 0, 4),
      );
      await forAll(194, 6, traces, ([[query, pipeline], scores]) => {
        vi.mocked(log.error).mockClear();
        const results = scores.map((score, i) => ({ memoryId: `mem_${i}`, score: score / 10 }));
        const id = writeRecallTrace(db, { tenantId: 'default', pipeline, query, results });
        const lines = errorLines('recall trace write failed');
        const logged = id === null && lines.length === 1 && carriesError(lines[0]);
        expect(logged ? 'logged with its error' : 'logged without the error').toBe('logged with its error');
      });
    } finally {
      closeHippoDb(db);
    }
  });
});
