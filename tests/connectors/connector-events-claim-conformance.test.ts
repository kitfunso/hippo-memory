import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConnectorDeadLetter, ConnectorEvent, DeliveryClaim } from '../../src/base/ports/store/connectors.js';
import {
  outcomeOf,
  seedTwoTenants,
  TENANT_A,
  type GroupCall,
  type Outcome,
  type TwoTenantFixture,
} from '../_helpers/store-conformance.js';
import { sqliteConnectorEventsSide, type LoggedEvent, type ParkedLetter } from '../_helpers/connector-sides.js';
import { copyTree } from '../_helpers/copy-tree.js';
import { breakWritesAndFreeing } from '../_helpers/delivery-hold-triggers.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

sessionPerTest();

type Value = { duplicate: boolean; archived: number } | boolean | number;
type Call = GroupCall<'heldWrites', Value>;

interface Side {
  readonly outcomes: readonly Outcome<Value>[];
  readonly events: readonly LoggedEvent[];
  readonly letters: readonly ParkedLetter[];
}

let fixture: TwoTenantFixture;
let home: string;
let copies = 0;

beforeAll(() => {
  fixture = seedTwoTenants();
  home = mkdtempSync(join(tmpdir(), 'hippo-connector-claims-'));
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

describe('HeldWrites delivery holds taken by a write', () => {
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
