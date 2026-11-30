import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import type {
  ConnectorDeadLetter,
  ConnectorEvent,
  ConnectorWriteOutcome,
  DeliveryClaim,
} from '../../src/base/ports/store/connectors.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import {
  outcomeOf,
  seedTwoTenants,
  TENANT_A,
  TENANT_B,
  type FixtureStore,
  type GroupCall,
  type Outcome,
  type TwoTenantFixture,
} from '../_helpers/store-conformance.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { sqliteConnectorEventsSide, type LoggedEvent, type ParkedLetter } from '../_helpers/connector-sides.js';
import { copyTree } from '../_helpers/copy-tree.js';
import { breakWritesAndFreeing } from '../_helpers/delivery-hold-triggers.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

sessionPerTest();

const ACTOR = 'connector:slack';
const REF = 'slack://T1/C1/1700.000001';
const HELD = { error: 'DeliveryHeldError: a slack delivery with this key is held already' };

type Value = ConnectorWriteOutcome | { duplicate: boolean; archived: number } | boolean | number | string | unknown[];
type Call = GroupCall<'heldWrites', Value>;

interface Side {
  readonly outcomes: readonly Outcome<Value>[];
  readonly events: readonly LoggedEvent[];
  readonly letters: readonly ParkedLetter[];
}

let fixture: TwoTenantFixture;
let home: string;
let copies = 0;
let message: MemoryEntry;
let messageB: MemoryEntry;

beforeAll(() => {
  fixture = seedTwoTenants();
  home = mkdtempSync(join(tmpdir(), 'hippo-connector-claims-'));
  message = createMemory('raw slack line about the outage', { tenantId: TENANT_A, kind: 'raw', artifactRef: REF });
  messageB = createMemory('globex raw slack line under the same ref', {
    tenantId: TENANT_B,
    kind: 'raw',
    artifactRef: REF,
  });
  for (const entry of [message, messageB]) writeEntry(fixture.dir, entry, { actor: 'cli' });
});

afterAll(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

async function conforms(calls: readonly Call[], prepare?: (root: string) => void): Promise<Side> {
  const root = join(home, `copy-${String(++copies)}`);
  copyTree(fixture.dir, root);
  prepare?.(root);
  const side = sqliteConnectorEventsSide(root);
  const outcomes: Outcome<Value>[] = [];
  for (const call of calls) outcomes.push(await outcomeOf(() => call(side.store.heldWrites, side.store)));
  await side.store.close();
  return { outcomes, events: side.events(), letters: side.letters() };
}

const values = (side: Side): unknown[] => side.outcomes.map((o) => ('value' in o ? o.value : o));
const slack = (eventId: string): ConnectorEvent => ({ connector: 'slack', eventId });
const held = (key: string): DeliveryClaim => ({ connector: 'slack', key, nowMs: 0, ttlMs: 1000 });
const claim =
  (key: string): Call =>
  (_g, store) =>
    store.connectorEvents.claimDelivery({ ...held(key), nowMs: 1 });
const mark =
  (event: ConnectorEvent, under: DeliveryClaim): Call =>
  (g) =>
    g.markEventSeen(event, undefined, under);
const park =
  (letter: ConnectorDeadLetter, under: DeliveryClaim): Call =>
  (g) =>
    g.parkDeadLetter(letter, under);
const writeUnder =
  (entry: MemoryEntry, event: ConnectorEvent, under: DeliveryClaim): Call =>
  (g) =>
    g.writeConnectorEntry({ entry, actor: ACTOR, event }, under);
const archiveUnder =
  (id: string, tenantId: string, event: ConnectorEvent, under: DeliveryClaim): Call =>
  (g) =>
    g.archiveConnectorEntry(
      { id, tenantId, event, actor: ACTOR, ownScope: null, role: 'admin', reason: 'source deleted' },
      under,
    );
const readBack =
  (tenantId: string, ...ids: string[]): Call =>
  async (_g, store: FixtureStore) =>
    (await store.entriesByIds(ids, tenantId)).map((e) => ({ id: e.id, tenantId: e.tenantId, kind: e.kind }));

describe('HeldWrites delivery holds taken by a write', () => {
  const raw = (content: string): MemoryEntry => createMemory(content, { tenantId: TENANT_A, kind: 'raw' });

  it('a held write takes the hold in its own transaction, and a held key stops it with DeliveryHeldError', async () => {
    const letter = {
      connector: 'slack',
      tenantId: TENANT_A,
      rawPayload: '{',
      error: 'invalid JSON',
      bucket: 'parse_error',
      signature: null,
    } as const;
    const second = raw('second claimed write');
    const side = await conforms([
      writeUnder(raw('first claimed write'), slack('Ev_w1'), held('sig-w')),
      claim('sig-w'),
      writeUnder(second, slack('Ev_w2'), held('sig-w')),
      mark(slack('Ev_m1'), held('sig-m')),
      claim('sig-m'),
      mark(slack('Ev_m2'), held('sig-m')),
      park(letter, held('sig-p')),
      claim('sig-p'),
      park(letter, held('sig-p')),
      archiveUnder(message.id, TENANT_A, slack('Ev_a1'), held('sig-a')),
      claim('sig-a'),
      archiveUnder(messageB.id, TENANT_B, slack('Ev_a2'), held('sig-a')),
      readBack(TENANT_B, messageB.id),
      readBack(TENANT_A, second.id),
    ]);
    expect(values(side)).toEqual([
      { outcome: 'written' },
      false,
      HELD,
      { duplicate: false, archived: 0 },
      false,
      HELD,
      1,
      false,
      HELD,
      expect.any(String),
      false,
      HELD,
      [{ id: messageB.id, tenantId: TENANT_B, kind: 'raw' }],
      [],
    ]);
    expect(side.events.map((e) => e.eventKey)).toEqual(['Ev_a1', 'Ev_m1', 'Ev_w1']);
    expect(side.letters).toHaveLength(1);
  });

  it('a held write that answers duplicate takes the hold, so a copy under its key is held', async () => {
    const first = raw('first under the event');
    const again = raw('second under the same event');
    const third = raw('third under a new event');
    const side = await conforms([
      writeUnder(first, slack('Ev_d'), held('sig-d1')),
      writeUnder(again, slack('Ev_d'), held('sig-d2')),
      claim('sig-d2'),
      writeUnder(third, slack('Ev_d3'), held('sig-d2')),
      readBack(TENANT_A, first.id, again.id, third.id),
    ]);
    expect(values(side)).toEqual([
      { outcome: 'written' },
      { outcome: 'duplicate', memoryId: first.id },
      false,
      HELD,
      [{ id: first.id, tenantId: TENANT_A, kind: 'raw' }],
    ]);
    expect(side.events.map((e) => e.eventKey)).toEqual(['Ev_d']);
  });

  it('a held write that fails takes no hold', async () => {
    const side = await conforms([
      writeUnder({ ...raw('under the id another tenant holds'), id: messageB.id }, slack('Ev_c'), held('sig-c')),
      claim('sig-c'),
      archiveUnder('mem_missing', TENANT_A, slack('Ev_n'), held('sig-n')),
      claim('sig-n'),
    ]);
    expect(values(side)).toEqual([
      { error: `ConflictError: Memory ${messageB.id} belongs to another tenant` },
      true,
      { error: 'NotFoundError: memory not found: mem_missing' },
      true,
    ]);
  });

  it('a held markEventSeen that fails takes no hold', async () => {
    const side = await conforms([mark(slack('Ev_f'), held('sig-f')), claim('sig-f')], (root) =>
      breakWritesAndFreeing(root, 'slack_event_log'),
    );
    expect(values(side)).toEqual([{ error: expect.stringContaining('write failed') }, true]);
    expect(side.events).toEqual([]);
  });

  it('a held parkDeadLetter that fails takes no hold', async () => {
    const letter = {
      connector: 'slack',
      tenantId: TENANT_A,
      rawPayload: '{',
      error: 'invalid JSON',
      bucket: 'parse_error',
      signature: null,
    } as const;
    const side = await conforms([park(letter, held('sig-q')), claim('sig-q')], (root) =>
      breakWritesAndFreeing(root, 'slack_dlq'),
    );
    expect(values(side)).toEqual([{ error: expect.stringContaining('write failed') }, true]);
    expect(side.letters).toEqual([]);
  });
});
