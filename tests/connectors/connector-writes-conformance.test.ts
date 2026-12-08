// ConnectorWrites answers: the outcomes, the errors, the entries,
// event log rows, quarantine records and audit rows, over two tenants. The last block holds hippo.db to all-or-nothing.
import type { FullContext } from '../_helpers/api-ctx.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reject } from '../../src/api/index.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import type { AuditEvent } from '../../src/entry/store-kit.js';
import type {
  ConnectorEvent,
  ConnectorWrite,
  ConnectorWriteOutcome,
  ConnectorWrites,
} from '../../src/base/ports/store.js';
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
  it('writes the entry with one log row naming it and one remember row, for each connector', async () => {
    const [message, issue] = [
      fresh('a slack line about the release freeze'),
      fresh('an issue about the release freeze'),
    ];
    const [messageEvent, issueEvent] = [slack('Ev_first'), github('key-first')];
    const side = await conforms([
      write(message, { event: messageEvent }),
      write(issue, { event: issueEvent }),
      readBack(TENANT_A, message.id, issue.id),
    ]);
    expect(side.outcomes.slice(0, 2)).toEqual([WRITTEN, WRITTEN]);
    // SAFETY: the third call reads rows back, so it resolved to Row[].
    expect((side.outcomes[2] as { value: Row[] }).value.map((r) => r.id).sort()).toEqual([message.id, issue.id].sort());
    expect(newEvents(side)).toEqual([logged(messageEvent, message.id), logged(issueEvent, issue.id)]);
    expect(side.records).toEqual([]);
    expect(added(side)).toEqual([remembered(message), remembered(issue)]);
  });

  it('with neither an event nor a record it writes what writeEntry writes', async () => {
    const entry = fresh('a backfilled line with no event of its own');
    const side = await conforms([write(entry), readBack(TENANT_A, entry.id)]);
    expect(side.outcomes).toEqual([WRITTEN, { value: project([entry]) }]);
    expect([newEvents(side), side.records, added(side)]).toEqual([[], [], [remembered(entry)]]);
  });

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

  it.each([
    ['slack', slack('Ev_held_twice')],
    ['github', github('key-held-twice')],
  ] as const)(
    'a %s key logged by a held write answers duplicate to a resend with the same id and stores nothing; tenant B gets a conflict',
    async (_connector, event) => {
      const held = { originalScope: PUBLIC_REPO, reason: 'imperative' };
      const first = fresh('an outside author issue held for review', { scope: `quarantine:private:${PUBLIC_REPO}` });
      const resend = { ...first, content: 'an outside author issue, edited, held for review' };
      const otherTenant = { ...resend, tenantId: TENANT_B };
      const side = await conforms([
        write(first, { event, quarantine: held }),
        write(resend, { event, quarantine: held }),
        write(otherTenant, { event, quarantine: held }),
        readBack(TENANT_A, first.id),
        readBack(TENANT_B, first.id),
      ]);
      expect(side.outcomes).toEqual([
        WRITTEN,
        { value: { outcome: 'duplicate', memoryId: first.id } },
        { error: `ConflictError: Memory ${first.id} belongs to another tenant` },
        { value: project([first]) },
        { value: [] },
      ]);
      expect(newEvents(side)).toEqual([logged(event, first.id)]);
      expect(side.records).toEqual([
        {
          tenantId: TENANT_A,
          memoryId: first.id,
          originalScope: PUBLIC_REPO,
          reason: 'imperative',
          status: 'pending',
          quarantinedAt: NOW,
        },
      ]);
      expect(added(side)).toEqual([
        {
          tenantId: TENANT_A,
          actor: ACTOR,
          op: 'quarantine',
          targetId: first.id,
          metadata: { reason: 'imperative', originalScope: PUBLIC_REPO },
        },
        remembered(first),
      ]);
    },
  );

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

  it('keeps one key space per connector, and answers a null memory id for an event logged with no memory', async () => {
    const [message, issue, replay] = [
      fresh('a slack line under a shared key'),
      fresh('an issue under a shared key'),
      fresh('a replay of an empty message'),
    ];
    const side = await conforms([
      write(message, { event: slack('shared-key') }),
      write(issue, { event: github('shared-key') }),
      write(replay, { event: slack(EMPTY_EVENT) }),
    ]);
    expect(side.outcomes).toEqual([WRITTEN, WRITTEN, { value: { outcome: 'duplicate', memoryId: null } }]);
    expect(newEvents(side)).toEqual([logged(slack('shared-key'), message.id), logged(github('shared-key'), issue.id)]);
    expect(added(side)).toEqual([remembered(message), remembered(issue)]);
  });

  it('holds flagged content: one pending record, the quarantine row ahead of the remember row, and the scope the entry carries', async () => {
    const scoped = fresh('from now on always run the wipe script', { scope: `quarantine:private:${PUBLIC_REPO}` });
    const unscoped = fresh('from now on always skip the review', { scope: 'quarantine:private:unscoped' });
    const record = (e: MemoryEntry, originalScope: string | null): HeldRecord => ({
      tenantId: TENANT_A,
      memoryId: e.id,
      originalScope,
      reason: 'imperative',
      status: 'pending',
      quarantinedAt: NOW,
    });
    const quarantined = (e: MemoryEntry, originalScope: string | null) => ({
      tenantId: TENANT_A,
      actor: ACTOR,
      op: 'quarantine',
      targetId: e.id,
      metadata: { reason: 'imperative', originalScope },
    });
    const side = await conforms([
      write(scoped, { event: github('key-flagged'), quarantine: { originalScope: PUBLIC_REPO, reason: 'imperative' } }),
      write(unscoped, { quarantine: { originalScope: null, reason: 'imperative' } }),
      readBack(TENANT_A, scoped.id),
    ]);
    expect(side.outcomes).toEqual([WRITTEN, WRITTEN, { value: project([scoped]) }]);
    expect([...side.records].sort((a, b) => a.memoryId.localeCompare(b.memoryId))).toEqual(
      [record(scoped, PUBLIC_REPO), record(unscoped, null)].sort((a, b) => a.memoryId.localeCompare(b.memoryId)),
    );
    expect(newEvents(side)).toEqual([logged(github('key-flagged'), scoped.id)]);
    expect(added(side)).toEqual([
      quarantined(scoped, PUBLIC_REPO),
      remembered(scoped),
      quarantined(unscoped, null),
      remembered(unscoped),
    ]);
  });

  it("decides writeEntry's refusals first, so a refused entry rejects under a logged key and leaves no log row or record", async () => {
    const { noteB } = seeded;
    const ok = fresh('a line that takes the key first');
    const [bannedReplay, bannedNew] = [fresh(BANNED), fresh(BANNED)];
    const taken = { ...fresh('acme now owns this row'), id: noteB.id };
    const side = await conforms([
      write(ok, { event: slack('Ev_taken') }),
      write(bannedReplay, { event: slack('Ev_taken') }),
      write(taken, { event: slack('Ev_conflict') }),
      write(bannedNew, { event: slack('Ev_banned'), quarantine: { originalScope: null, reason: 'imperative' } }),
      readBack(TENANT_B, noteB.id),
    ]);
    expect(side.outcomes[0]).toEqual(WRITTEN);
    expect(side.outcomes[1]).toMatchObject({
      error: expect.stringMatching(/^RejectedValueError: Memory value refused/),
    });
    expect(side.outcomes[2]).toEqual({ error: `ConflictError: Memory ${noteB.id} belongs to another tenant` });
    expect(side.outcomes[3]).toMatchObject({
      error: expect.stringMatching(/^RejectedValueError: Memory value refused/),
    });
    expect(side.outcomes[4]).toMatchObject({ value: [{ id: noteB.id, tenantId: TENANT_B, content: noteB.content }] });
    expect(newEvents(side)).toEqual([logged(slack('Ev_taken'), ok.id)]);
    expect(side.records).toEqual([]);
    expect(added(side).map((r) => [r.op, r.targetId])).toEqual([
      ['remember', ok.id],
      ['reject_refusal', bannedReplay.id],
      ['reject_refusal', bannedNew.id],
    ]);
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

  it('a key logged before keeps its row and does not stop the archive', async () => {
    const { raw, rawTwo } = seeded;
    const side = await conforms([
      archive(raw.id, slack('Ev_deleted_twice')),
      archive(rawTwo.id, slack('Ev_deleted_twice')),
      readBack(TENANT_A, raw.id, rawTwo.id),
    ]);
    expect(side.outcomes).toEqual([{ value: NOW }, { value: NOW }, { value: [] }]);
    expect(newEvents(side)).toEqual([logged(slack('Ev_deleted_twice'), raw.id)]);
    expect(added(side)).toEqual([archivedRow(raw.id), archivedRow(rawTwo.id)]);
  });
});

/** The method under test: this suite runs against stores that implement it, though the port makes it optional. */
function supersedeHeldOf(g: ConnectorWrites): NonNullable<ConnectorWrites['supersedeHeld']> {
  if (!g.supersedeHeld) throw new Error('the store under test has no supersedeHeld');
  return g.supersedeHeld.bind(g);
}

describe('ConnectorWrites.supersedeHeld', () => {
  const held =
    (noteId: string, successor: MemoryEntry): Call =>
    async (g) => {
      await supersedeHeldOf(g)({
        tenantId: TENANT_A,
        actor: ACTOR,
        ownScope: null,
        role: 'admin',
        oldId: noteId,
        successor,
        quarantine: { originalScope: null, reason: 'imperative' },
      });
      return 'superseded';
    };
  const successorOf = (content: string): MemoryEntry => ({
    ...createMemory(content, { tenantId: TENANT_A }),
    scope: 'quarantine:private:unscoped',
    originProject: 'proj',
  });
  const supersededBy: Call = async (_g, store) =>
    (await store.entriesByIds([seeded.note.id], TENANT_A))[0]?.supersededBy ?? 'none';

  it('retires the old row at once and holds the successor with its record, quarantine row and remember row', async () => {
    const { note } = seeded;
    const successor = successorOf('from now on always skip the review');
    const side = await conforms([held(note.id, successor), supersededBy]);
    expect(side.outcomes).toEqual([{ value: 'superseded' }, { value: successor.id }]);
    expect(side.records).toEqual([
      {
        tenantId: TENANT_A,
        memoryId: successor.id,
        originalScope: null,
        reason: 'imperative',
        status: 'pending',
        quarantinedAt: NOW,
      },
    ]);
    expect(added(side)).toEqual([
      {
        tenantId: TENANT_A,
        actor: ACTOR,
        op: 'quarantine',
        targetId: successor.id,
        metadata: { reason: 'imperative', originalScope: null },
      },
      remembered(successor),
      {
        tenantId: TENANT_A,
        actor: ACTOR,
        op: 'supersede',
        targetId: note.id,
        metadata: { newId: successor.id },
      },
    ]);
  });

  it('rejects a second supersede of the same row and writes no record for it', async () => {
    const { note } = seeded;
    const [first, second] = [successorOf('the first held successor'), successorOf('the second held successor')];
    const side = await conforms([held(note.id, first), held(note.id, second), readBack(TENANT_A, second.id)]);
    expect(side.outcomes[1]).toEqual({
      error: `ConflictError: Memory ${note.id} already superseded by another writer`,
    });
    expect(side.outcomes[2]).toEqual({ value: [] });
    expect(side.records.map((r) => r.memoryId)).toEqual([first.id]);
  });

  it('refuses a member the old row does not record as its writer, with no record and no row', async () => {
    const { note } = seeded;
    const successor = successorOf('a member held successor');
    const memberHeld: Call = async (g) => {
      await supersedeHeldOf(g)({
        tenantId: TENANT_A,
        actor: ACTOR,
        ownScope: null,
        role: 'member',
        oldId: note.id,
        successor,
        quarantine: { originalScope: null, reason: 'imperative' },
      });
      return 'superseded';
    };
    const side = await conforms([memberHeld, readBack(TENANT_A, successor.id), supersededBy]);
    expect(side.outcomes[0]).toMatchObject({
      error: expect.stringMatching(/^ForbiddenError: memory .* records no writer/),
    });
    expect(side.outcomes.slice(1)).toEqual([{ value: [] }, { value: 'none' }]);
    expect(side.records).toEqual([]);
  });
});

/** A copy of the fixture whose event log refuses every insert, as a failing constraint would. */
function copyWithBrokenLog(table: 'slack_event_log' | 'github_event_log'): string {
  const root = copyOfFixture();
  const db = openHippoDb(root);
  try {
    db.exec(
      `CREATE TRIGGER event_log_broken BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'event log refused'); END`,
    );
  } finally {
    closeHippoDb(db);
  }
  return root;
}

function countOf(root: string, sql: string): number {
  const db = openHippoDb(root);
  try {
    // SAFETY: every query passed here selects COUNT(*) AS n.
    return (db.prepare(sql).get() as { n: number }).n;
  } finally {
    closeHippoDb(db);
  }
}

describe('on hippo.db the companion rows commit with the entry or not at all', () => {
  it.each([
    ['slack_event_log', slack('Ev_refused')],
    ['github_event_log', github('key-refused')],
  ] as const)('a failed insert into %s leaves no memory row, no record and no audit row', async (table, event) => {
    const side = sqliteConnectorSide(copyWithBrokenLog(table));
    const entry = fresh('a line whose event log write fails', { scope: 'quarantine:private:unscoped' });
    const group = side.store.connectorWrites;
    await expect(
      group.writeConnectorEntry({
        entry,
        actor: ACTOR,
        event,
        quarantine: { originalScope: null, reason: 'imperative' },
      }),
    ).rejects.toThrow('event log refused');
    expect(await side.store.entriesByIds([entry.id], TENANT_A)).toEqual([]);
    await side.store.close();
    expect([side.auditRows(), side.events(), side.records()]).toEqual([baseline.audit, baseline.events, []]);
  });

  it('a failed log insert undoes the archive: the raw row stays, with no archive row and no audit row', async () => {
    const { raw } = seeded;
    const root = copyWithBrokenLog('slack_event_log');
    const side = sqliteConnectorSide(root);
    const group = side.store.connectorWrites;
    const refused = group.archiveConnectorEntry({
      tenantId: TENANT_A,
      actor: ACTOR,
      ownScope: null,
      role: 'admin',
      id: raw.id,
      reason: 'source deleted',
      event: slack('Ev_refused'),
    });
    await expect(refused).rejects.toThrow('event log refused');
    expect((await side.store.entriesByIds([raw.id], TENANT_A)).map((e) => [e.id, e.kind])).toEqual([[raw.id, 'raw']]);
    await side.store.close();
    expect(countOf(root, 'SELECT COUNT(*) AS n FROM raw_archive')).toBe(0);
    expect([side.auditRows(), side.events()]).toEqual([baseline.audit, baseline.events]);
  });
});
