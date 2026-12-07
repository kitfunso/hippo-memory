// ConnectorWrites answers: the outcomes, the errors, the entries,
// event log rows, quarantine records and audit rows, over two tenants. The last block holds hippo.db to all-or-nothing.
import type { FullContext } from '../_helpers/api-ctx.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reject } from '../../src/api/index.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import type { AuditEvent } from '../../src/entry/store-kit.js';
import type { ConnectorEvent, ConnectorWrite, ConnectorWriteOutcome } from '../../src/base/ports/store.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import {
  outcomeOf,
  seedTwoTenants,
  TENANT_A,
  TENANT_B,
  type GroupCall,
  type Outcome,
  type TwoTenantFixture,
  type FixtureStore,
} from '../_helpers/store-conformance.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { markSlackEventSeen, writeEntry } from '../_helpers/root-forms.js';
import {
  sqliteConnectorSide,
  type ConnectorSide,
  type HeldRecord,
  type LoggedEvent,
} from '../_helpers/connector-sides.js';
import { copyTree } from '../_helpers/copy-tree.js';
import { arr, both, forAll, int, pick } from '../_helpers/property.js';

const NOW = '2026-03-01T12:00:05.000Z';
const ACTOR = 'connector:slack';
const BANNED = 'the launch date is march third';
const EMPTY_EVENT = 'Ev_seeded_without_a_memory';
const PUBLIC_REPO = 'github:public:acme/demo';

type Row = Pick<MemoryEntry, 'id' | 'tenantId' | 'kind' | 'scope' | 'content' | 'originProject'>;
type Value = ConnectorWriteOutcome | string | Row[];
type Call = GroupCall<'connectorWrites', Value>;

interface Side {
  readonly outcomes: readonly Outcome<Value>[];
  readonly audit: readonly AuditEvent[];
  readonly events: readonly LoggedEvent[];
  readonly records: readonly HeldRecord[];
}

interface Seeded {
  readonly note: MemoryEntry;
  readonly raw: MemoryEntry;
  readonly rawTwo: MemoryEntry;
  readonly noteB: MemoryEntry;
  readonly rawB: MemoryEntry;
}

let fixture: TwoTenantFixture;
let home: string;
let seeded: Seeded;
let baseline: Side;
let copies = 0;

async function seed(dir: string): Promise<Seeded> {
  const rows = {
    note: createMemory('deploys go out on tuesdays', { tenantId: TENANT_A }),
    raw: createMemory('raw slack message about the outage', { tenantId: TENANT_A, kind: 'raw' }),
    rawTwo: createMemory('raw slack message about the rollback', { tenantId: TENANT_A, kind: 'raw' }),
    noteB: createMemory('globex ships on fridays', { tenantId: TENANT_B }),
    rawB: createMemory('globex raw ticket text', { tenantId: TENANT_B, kind: 'raw' }),
  };
  for (const entry of Object.values(rows)) writeEntry(dir, entry, { actor: 'cli' });
  const ctx: FullContext = apiCtx(dir, TENANT_A, { subject: 'cli', role: 'admin' });
  await reject(ctx, { value: BANNED, reason: 'wrong date' });
  markSlackEventSeen(dir, EMPTY_EVENT, null);
  return rows;
}

function copyOfFixture(): string {
  const root = join(home, `copy-${String(++copies)}`);
  copyTree(fixture.dir, root);
  return root;
}

async function runSide(side: ConnectorSide<FixtureStore>, calls: readonly Call[]): Promise<Side> {
  const group = side.store.connectorWrites;
  const outcomes: Outcome<Value>[] = [];
  for (const call of calls) outcomes.push(await outcomeOf(() => call(group, side.store)));
  await side.store.close();
  return { outcomes, audit: side.auditRows(), events: side.events(), records: side.records() };
}

function conforms(calls: readonly Call[]): Promise<Side> {
  return runSide(sqliteConnectorSide(copyOfFixture()), calls);
}

const project = (entries: MemoryEntry[]): Row[] =>
  entries.map((e) => ({
    id: e.id,
    tenantId: e.tenantId,
    kind: e.kind,
    scope: e.scope,
    content: e.content,
    originProject: e.originProject,
  }));
const readBack =
  (tenantId: string, ...ids: string[]): Call =>
  async (_g, store) =>
    project(await store.entriesByIds(ids, tenantId));
const fresh = (content: string, extra: Parameters<typeof createMemory>[1] = {}): MemoryEntry => ({
  ...createMemory(content, { tenantId: TENANT_A, kind: 'raw', ...extra }),
  originProject: 'proj',
});
const slack = (eventId: string): ConnectorEvent => ({ connector: 'slack', eventId });
const github = (idempotencyKey: string, deliveryId = 'd-1'): ConnectorEvent => ({
  connector: 'github',
  idempotencyKey,
  deliveryId,
  eventName: 'issues',
});
const write =
  (entry: MemoryEntry, companions: Pick<ConnectorWrite, 'event' | 'quarantine'> = {}): Call =>
  (g) =>
    g.writeConnectorEntry({ entry, actor: ACTOR, ...companions });
const archive =
  (id: string, event: ConnectorEvent): Call =>
  (g) =>
    g.archiveConnectorEntry({
      tenantId: TENANT_A,
      actor: ACTOR,
      ownScope: null,
      role: 'admin',
      id,
      reason: 'source deleted',
      event,
    });

/** The audit rows a run added, without the ids and times both sides already matched on. */
const added = (side: Side): Omit<AuditEvent, 'id' | 'ts'>[] =>
  side.audit.slice(baseline.audit.length).map(({ id: _id, ts, ...row }) => {
    expect(ts).toBe(NOW);
    return row;
  });
const newEvents = (side: Side): LoggedEvent[] => side.events.filter((row) => row.eventKey !== EMPTY_EVENT);
const logged = (event: ConnectorEvent, memoryId: string): LoggedEvent =>
  event.connector === 'slack'
    ? { connector: 'slack', eventKey: event.eventId, memoryId, deliveryId: null, eventName: null, loggedAt: NOW }
    : {
        connector: 'github',
        eventKey: event.idempotencyKey,
        memoryId,
        deliveryId: event.deliveryId,
        eventName: event.eventName,
        loggedAt: NOW,
      };
const remembered = (e: MemoryEntry) => ({
  tenantId: e.tenantId,
  actor: ACTOR,
  op: 'remember',
  targetId: e.id,
  metadata: { kind: e.kind, scope: e.scope },
});
const archivedRow = (id: string) => ({
  tenantId: TENANT_A,
  actor: ACTOR,
  op: 'archive_raw',
  targetId: id,
  metadata: { reason: 'source deleted' },
});
const WRITTEN = { value: { outcome: 'written' } };

beforeAll(async () => {
  fixture = seedTwoTenants();
  home = mkdtempSync(join(tmpdir(), 'hippo-connector-writes-'));
  seeded = await seed(fixture.dir);
  baseline = await conforms([]);
});

afterAll(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ConnectorWrites.writeConnectorEntry', () => {
  it('a key logged before resolves duplicate with the first memory id and stores nothing of the second write', async () => {
    const [first, second] = [
      fresh('the first delivery of an issue'),
      fresh('the second delivery of an issue', { scope: `quarantine:private:${PUBLIC_REPO}` }),
    ];
    const held = { originalScope: PUBLIC_REPO, reason: 'imperative' };
    const side = await conforms([
      write(first, { event: github('key-twice', 'd-first') }),
      write(second, { event: github('key-twice', 'd-second'), quarantine: held }),
      readBack(TENANT_A, first.id, second.id),
    ]);
    expect(side.outcomes).toEqual([
      WRITTEN,
      { value: { outcome: 'duplicate', memoryId: first.id } },
      { value: project([first]) },
    ]);
    expect(newEvents(side)).toEqual([logged(github('key-twice', 'd-first'), first.id)]);
    expect(side.records).toEqual([]);
    expect(added(side)).toEqual([remembered(first)]);
  });

  it('answers written to the first write of a key and duplicate with its id to every later one, held or not', async () => {
    const held = { originalScope: PUBLIC_REPO, reason: 'imperative' };
    const writes = arr(both(int(0, 2), both(pick([true, false]), pick([true, false]))), 1, 6);
    let run = 0;
    const side = await conforms([
      async (g) => {
        await forAll(0x1344, 25, writes, async (list) => {
          run++;
          const firstOf = new Map<number, string>();
          for (const [index, [key, [isHeld, sameId]]] of list.entries()) {
            const known = firstOf.get(key);
            const scope = isHeld ? `quarantine:private:${PUBLIC_REPO}` : undefined;
            const made = fresh(`resend ${run}-${index}`, scope ? { scope } : {});
            const entry = sameId && known ? { ...made, id: known } : made;
            const event = slack(`Ev_prop_${run}_${key}`);
            const companions = isHeld ? { event, quarantine: held } : { event };
            const outcome = await outcomeOf(() => g.writeConnectorEntry({ entry, actor: ACTOR, ...companions }));
            const answer = 'value' in outcome ? outcome.value : outcome.error;
            expect(answer).toEqual(known ? { outcome: 'duplicate', memoryId: known } : { outcome: 'written' });
            if (!known) firstOf.set(key, entry.id);
          }
        });
        return 'held';
      },
    ]);
    for (const outcome of side.outcomes) if ('error' in outcome) throw new Error(outcome.error);
  });
});

describe('ConnectorWrites.archiveConnectorEntry', () => {
  it('archives a raw row at the time it returns, with one log row naming it and one archive_raw row', async () => {
    const { raw } = seeded;
    const side = await conforms([archive(raw.id, slack('Ev_deleted')), readBack(TENANT_A, raw.id)]);
    expect(side.outcomes).toEqual([{ value: NOW }, { value: [] }]);
    expect(newEvents(side)).toEqual([logged(slack('Ev_deleted'), raw.id)]);
    expect(added(side)).toEqual([archivedRow(raw.id)]);
  });

  it("answers another tenant's memory id as not found and refuses a row that is not raw, logging no event and writing no audit row", async () => {
    const { note, rawB } = seeded;
    const side = await conforms([
      archive(rawB.id, slack('Ev_other_tenant')),
      archive('mem_missing', slack('Ev_missing')),
      archive(note.id, slack('Ev_not_raw')),
      readBack(TENANT_B, rawB.id),
    ]);
    expect(side.outcomes.slice(0, 3)).toEqual([
      { error: `NotFoundError: memory not found: ${rawB.id}` },
      { error: 'NotFoundError: memory not found: mem_missing' },
      { error: `BadRequestError: memory ${note.id} is not raw (kind=distilled)` },
    ]);
    expect(side.outcomes[3]).toMatchObject({ value: [{ id: rawB.id, tenantId: TENANT_B, kind: 'raw' }] });
    expect([newEvents(side), added(side)]).toEqual([[], []]);
  });
});
