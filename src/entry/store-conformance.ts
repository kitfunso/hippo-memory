// The store-kit suite for an add-on's own HippoStore. The caller's test runner comes in as data.
import { NotFoundError } from '../base/errors/api-errors.js';
import { DeliveryHeldError } from '../base/errors/delivery-held.js';
import { createMemory, type MemoryEntry } from '../base/memory/entry.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../base/memory/strength.js';
import { hasGroup, type HippoStore } from '../base/ports/store-index.js';
import type {
  ConnectorDeadLetter,
  ConnectorEvent,
  ConnectorEvents,
  DeliveryClaim,
  HeldWrites,
} from '../base/ports/store.js';
import type { AuditOp } from '../base/records/audit-ops.js';
import { mergedHeader, mergedText } from '../base/util/same-text.js';
import { forgottenChecks } from './store-conformance-forgotten.js';

interface Expectation<T> {
  toBe(expected: T): void;
}

/** The three functions of vitest, jest or node:test that the suite registers its checks with. */
export interface ConformanceRunner {
  describe(name: string, body: () => void): void;
  it(name: string, body: () => Promise<void>): void;
  expect<T>(actual: T): Expectation<T>;
}

const AT = '2026-03-01T12:00:00.000Z';
const LATER = '2026-03-01T13:00:00.000Z';

let minted = 0;

function newKey(tenantId: string) {
  minted += 1;
  return {
    keyId: `hk_conformance${minted}`,
    keyHash: 'conformance-hash',
    tenantId,
    label: null,
    role: 'member' as const,
    createdAt: AT,
    ownerSubject: null,
    expiresAt: null,
  };
}

async function withStore(
  open: () => Promise<HippoStore> | HippoStore,
  run: (store: HippoStore) => Promise<void>,
) {
  const store = await open();
  try {
    await run(store);
  } finally {
    await store.close();
  }
}

async function failureOf<R>(run: () => Promise<R>): Promise<string | undefined> {
  try {
    await run();
  } catch (err) {
    return err instanceof Error ? `${err.name}: ${err.message}` : undefined;
  }
  return undefined;
}

function revoke(
  store: HippoStore,
  { tenantId, keyId, at }: { tenantId: string; keyId: string; at: string },
) {
  return store.keyWrites.changeApiKey('revoke', { tenantId, keyId, actor: 'conformance', at });
}

type AuditSeed = readonly [string, string, AuditOp, string];

const AUDIT_ROWS: readonly AuditSeed[] = [
  ['conf-a', 'conformance:a', 'remember', 't1'],
  ['conf-a', 'conformance:a', 'forget', 't2'],
  ['conf-a', 'conformance:b', 'remember', 't3'],
  ['conf-a', 'conformance:a', 'remember', 't4'],
  ['conf-a', 'conformance:b', 'recall', 't5'],
  ['conf-b', 'conformance:a', 'remember', 't6'],
  ['conf-a', 'Conformance:A', 'remember', 't7'],
];

const OTHER_TENANT_ROWS: readonly AuditSeed[] = [
  ['conf-b', 'conformance:a', 'remember', 't8'],
  ['conf-b', 'conformance:b', 'recall', 't9'],
];

const AFTER_PRUNE_ROWS: readonly AuditSeed[] = [
  ['conf-a', 'conformance:a', 'remember', 't10'],
  ['conf-a', 'conformance:b', 'recall', 't11'],
];

async function seedAuditRows(store: HippoStore, rows: readonly AuditSeed[] = AUDIT_ROWS) {
  for (const [tenantId, actor, op, targetId] of rows) {
    await store.appendAuditEvents([{ tenantId, actor, op, targetId }]);
  }
}

const targetsOf = (rows: readonly { targetId: string | null }[]) =>
  JSON.stringify(rows.map((row) => row.targetId));

function nullFirstThenId(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a < b ? -1 : 1;
}

const sortedTargetsOf = (rows: readonly { targetId: string | null }[]) =>
  JSON.stringify(rows.map((row) => row.targetId).sort(nullFirstThenId));

function stampMs(ts: string): number {
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) {
    throw new Error(
      `the suite reads an audit ts with Date.parse, and the store answered ${JSON.stringify(ts)}`,
    );
  }
  return ms;
}

interface Stamped {
  readonly ts: string;
  readonly id: number;
}

function newestFirst(a: Stamped, b: Stamped): number {
  const byInstant = stampMs(b.ts) - stampMs(a.ts);
  if (byInstant !== 0) return byInstant;
  if (a.ts !== b.ts) return a.ts < b.ts ? 1 : -1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}

async function ownRowsOf(store: HippoStore, op?: AuditOp) {
  const rows = await store.auditLog.listAuditEvents({ tenantId: 'conf-a' });
  return rows
    .filter((row) => row.actor === 'conformance:a' && (op === undefined || row.op === op))
    .sort(newestFirst);
}

function auditReadChecks(
  { describe, it, expect }: ConformanceRunner,
  open: () => Promise<HippoStore> | HippoStore,
): void {
  describe('store conformance: audit reads', () => {
    it('reads only the rows the actor wrote in the asking tenant, newest first', () =>
      withStore(open, async (store) => {
        await seedAuditRows(store);
        const own = await ownRowsOf(store);
        expect(sortedTargetsOf(own)).toBe('["t1","t2","t4"]');
        const mine = await store.auditLog.listAuditEvents({
          tenantId: 'conf-a',
          actor: 'conformance:a',
        });
        expect(targetsOf(mine)).toBe(targetsOf(own));
      }));

    it('narrows by op as well as by actor', () =>
      withStore(open, async (store) => {
        await seedAuditRows(store);
        const own = await ownRowsOf(store, 'remember');
        expect(sortedTargetsOf(own)).toBe('["t1","t4"]');
        const remembered = await store.auditLog.listAuditEvents({
          tenantId: 'conf-a',
          actor: 'conformance:a',
          op: 'remember',
        });
        expect(targetsOf(remembered)).toBe(targetsOf(own));
      }));

    it('counts the limit over the actor rows alone, and resumes below a position', () =>
      withStore(open, async (store) => {
        await seedAuditRows(store);
        const own = await ownRowsOf(store);
        expect(sortedTargetsOf(own)).toBe('["t1","t2","t4"]');
        const query = { tenantId: 'conf-a', actor: 'conformance:a', limit: 1 };
        const first = await store.auditLog.listAuditEvents(query);
        expect(targetsOf(first)).toBe(targetsOf(own.slice(0, 1)));
        const last = first[0];
        const second = await store.auditLog.listAuditEvents({
          ...query,
          after: last === undefined ? undefined : { key: last.ts, id: last.id },
        });
        expect(targetsOf(second)).toBe(targetsOf(own.slice(1, 2)));
      }));
  });
}

interface AuditRead {
  tenantId: string;
  actor?: string;
}

interface AuditPosition {
  readonly key: string;
  readonly id: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function idAbove(id: number): number {
  let step = 1;
  while (id + step <= id) step *= 2;
  return id + step;
}

function idBelow(id: number): number {
  let step = 1;
  while (id - step >= id) step *= 2;
  return id - step;
}

const isBelow = (row: Stamped, position: AuditPosition) =>
  newestFirst(row, { ts: position.key, id: position.id }) > 0;

const RESUME_READS: readonly AuditRead[] = [
  { tenantId: 'conf-a' },
  { tenantId: 'conf-a', actor: 'conformance:a' },
  { tenantId: 'conf-b' },
  { tenantId: 'conf-b', actor: 'conformance:a' },
];

async function seedAndTakeCursor(store: HippoStore) {
  await seedAuditRows(store);
  await seedAuditRows(store, OTHER_TENANT_ROWS);
  const [page] = await store.auditLog.listAuditEvents({ tenantId: 'conf-a', limit: 1 });
  if (page === undefined) throw new Error('the admin read of conf-a answered no row');
  const cursor: AuditPosition = { key: page.ts, id: page.id };
  return { cursor, targetId: page.targetId };
}

async function expectResumes(
  store: HippoStore,
  expect: ConformanceRunner['expect'],
  cursor: AuditPosition,
): Promise<void> {
  const stamps: number[] = [];
  const ids: number[] = [];
  for (const tenantId of ['conf-a', 'conf-b']) {
    const rows = await store.auditLog.listAuditEvents({ tenantId });
    stamps.push(...rows.map((row) => stampMs(row.ts)));
    ids.push(...rows.map((row) => row.id));
  }
  const afterKey = new Date(Math.max(...stamps) + DAY_MS).toISOString();
  const beforeKey = new Date(Math.min(...stamps) - DAY_MS).toISOString();
  const aboveEvery = idAbove(Math.max(...ids));
  const belowEvery = idBelow(Math.min(...ids));
  const positionIds = [cursor.id, aboveEvery, belowEvery];
  for (const read of RESUME_READS) {
    const listing = await store.auditLog.listAuditEvents(read);
    const newest = listing[0];
    if (newest === undefined) throw new Error(`the read of ${read.tenantId} answered no row`);
    const resumeFrom = async (position: AuditPosition) =>
      targetsOf(await store.auditLog.listAuditEvents({ ...read, after: position }));
    for (const id of positionIds) {
      expect(await resumeFrom({ key: afterKey, id })).toBe(targetsOf(listing));
      expect(await resumeFrom({ key: beforeKey, id })).toBe('[]');
    }
    expect(await resumeFrom({ key: newest.ts, id: aboveEvery })).toBe(targetsOf(listing));
    const atNewest = { key: newest.ts, id: belowEvery };
    const older = listing.filter((row) => isBelow(row, atNewest));
    expect(await resumeFrom(atNewest)).toBe(targetsOf(older));
    const below = listing.filter((row) => isBelow(row, cursor));
    expect(await resumeFrom(cursor)).toBe(targetsOf(below));
  }
}

async function expectResumeAfterPrune(
  store: HippoStore,
  expect: ConformanceRunner['expect'],
): Promise<void> {
  if (!hasGroup(store, 'auditMaintenance')) return;
  const { cursor, targetId } = await seedAndTakeCursor(store);
  const pruned = await store.auditMaintenance.pruneAuditRows({
    tenantId: 'conf-a',
    cutoff: new Date(stampMs(cursor.key) + 1).toISOString(),
    actor: 'conformance:a',
    olderThanDays: 0,
    dryRun: false,
  });
  expect(pruned > 0).toBe(true);
  await seedAuditRows(store, AFTER_PRUNE_ROWS);
  const left = await store.auditLog.listAuditEvents({ tenantId: 'conf-a' });
  expect(left.some((row) => row.targetId === targetId)).toBe(false);
  await expectResumes(store, expect, cursor);
}

function auditActorChecks(
  { describe, it, expect }: ConformanceRunner,
  open: () => Promise<HippoStore> | HippoStore,
): void {
  describe('store conformance: audit actor match', () => {
    it('matches the actor exactly, so a name that differs only in case reads its own rows', () =>
      withStore(open, async (store) => {
        await seedAuditRows(store);
        const upper = await store.auditLog.listAuditEvents({
          tenantId: 'conf-a',
          actor: 'Conformance:A',
        });
        expect(targetsOf(upper)).toBe('["t7"]');
      }));

    it('reads nothing for an empty actor, not the whole tenant', () =>
      withStore(open, async (store) => {
        await seedAuditRows(store);
        const none = await store.auditLog.listAuditEvents({ tenantId: 'conf-a', actor: '' });
        expect(targetsOf(none)).toBe('[]');
      }));

    it("resumes from positions before and after every row, and from another tenant's position", () =>
      withStore(open, async (store) => {
        const { cursor } = await seedAndTakeCursor(store);
        await expectResumes(store, expect, cursor);
      }));

    it('resumes from positions whose row a prune deleted', () =>
      withStore(open, (store) => expectResumeAfterPrune(store, expect)));
  });
}

const CONNECTOR_ACTOR = 'connector:slack';
const HELD_TENANT = 'conf-held';
const OTHER_HELD_TENANT = 'conf-held-other';

async function refusedAsHeld<R>(run: () => Promise<R>): Promise<boolean> {
  try {
    await run();
  } catch (err) {
    return err instanceof DeliveryHeldError;
  }
  return false;
}

const slackEvent = (eventId: string): ConnectorEvent => ({ connector: 'slack', eventId });

const deliveryHold = (key: string): DeliveryClaim => ({
  connector: 'slack',
  key,
  nowMs: 0,
  ttlMs: 1000,
});

const rawRow = (
  content: string,
  tenantId: string,
  artifactRef: string | null = null,
): MemoryEntry =>
  createMemory(
    content,
    { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, kind: 'raw', tenantId, artifactRef },
    new Date(AT),
  );

const rawArchiveOf = (id: string, event: ConnectorEvent, tenantId = HELD_TENANT) => ({
  id,
  tenantId,
  event,
  actor: CONNECTOR_ACTOR,
  ownScope: null,
  role: 'admin' as const,
  reason: 'source deleted',
});

const parkable: ConnectorDeadLetter = {
  connector: 'slack',
  tenantId: HELD_TENANT,
  rawPayload: '{',
  error: 'invalid JSON',
  bucket: 'parse_error',
  signature: null,
};

async function withHeldStore(
  open: () => Promise<HippoStore> | HippoStore,
  run: (held: HeldStore) => Promise<void>,
) {
  await withStore(open, async (store) => {
    if (hasGroup(store, 'heldWrites') && hasGroup(store, 'connectorEvents')) {
      await run({ held: store.heldWrites, events: store.connectorEvents, store });
    }
  });
}

const isFree = (events: ConnectorEvents, key: string) =>
  events.claimDelivery({ ...deliveryHold(key), nowMs: 1 });

const seenOf = async (events: ConnectorEvents, eventId: string) =>
  (await events.eventRecord(slackEvent(eventId))).seen;

const keptOf = async (store: HippoStore, ...rows: MemoryEntry[]) =>
  (
    await store.entriesByIds(
      rows.map((row) => row.id),
      HELD_TENANT,
    )
  )
    .map((row) => row.id)
    .join();

type Expect = ConformanceRunner['expect'];

interface HeldStore {
  readonly held: HeldWrites;
  readonly events: ConnectorEvents;
  readonly store: HippoStore;
}

async function expectWriteHolds(expect: Expect, { held, events, store }: HeldStore): Promise<void> {
  const first = rawRow('first held write', HELD_TENANT);
  const second = rawRow('second held write', HELD_TENANT);
  const written = await held.writeConnectorEntry(
    { entry: first, actor: CONNECTOR_ACTOR, event: slackEvent('Ev_w1') },
    deliveryHold('sig-w'),
  );
  expect(JSON.stringify(written)).toBe('{"outcome":"written"}');
  expect(await isFree(events, 'sig-w')).toBe(false);
  expect(await seenOf(events, 'Ev_w1')).toBe(true);
  const stopped = await refusedAsHeld(() =>
    held.writeConnectorEntry(
      { entry: second, actor: CONNECTOR_ACTOR, event: slackEvent('Ev_w2') },
      deliveryHold('sig-w'),
    ),
  );
  expect(stopped).toBe(true);
  expect(await seenOf(events, 'Ev_w2')).toBe(false);
  expect(await keptOf(store, first, second)).toBe(first.id);
}

async function expectMarkHolds(expect: Expect, { held, events }: HeldStore): Promise<void> {
  const marked = await held.markEventSeen(slackEvent('Ev_m1'), undefined, deliveryHold('sig-m'));
  expect(marked.duplicate).toBe(false);
  expect(marked.archived).toBe(0);
  expect(await isFree(events, 'sig-m')).toBe(false);
  expect(await seenOf(events, 'Ev_m1')).toBe(true);
  const stopped = await refusedAsHeld(() =>
    held.markEventSeen(slackEvent('Ev_m2'), undefined, deliveryHold('sig-m')),
  );
  expect(stopped).toBe(true);
  expect(await seenOf(events, 'Ev_m2')).toBe(false);
}

async function expectParkHolds(expect: Expect, { held, events }: HeldStore): Promise<void> {
  const parkedId = await held.parkDeadLetter(parkable, deliveryHold('sig-p'));
  expect(await isFree(events, 'sig-p')).toBe(false);
  const stopped = await refusedAsHeld(() => held.parkDeadLetter(parkable, deliveryHold('sig-p')));
  expect(stopped).toBe(true);
  const parked = await events.deadLetters('slack', HELD_TENANT, { limit: 10 });
  expect(String(parked.length)).toBe('1');
  expect(String(parkedId)).toBe(String(parked[0]?.id));
}

async function expectArchiveHolds(
  expect: Expect,
  { held, events, store }: HeldStore,
): Promise<void> {
  const line = rawRow('raw slack line', HELD_TENANT, 'slack://T1/C1/1700.000001');
  const other = rawRow('another raw slack line', OTHER_HELD_TENANT, 'slack://T1/C1/1700.000002');
  await store.entryWrites.writeEntry({ entry: line, actor: 'conformance' });
  await store.entryWrites.writeEntry({ entry: other, actor: 'conformance' });
  await held.archiveConnectorEntry(
    rawArchiveOf(line.id, slackEvent('Ev_a1')),
    deliveryHold('sig-a'),
  );
  expect(await isFree(events, 'sig-a')).toBe(false);
  expect(await seenOf(events, 'Ev_a1')).toBe(true);
  const stopped = await refusedAsHeld(() =>
    held.archiveConnectorEntry(
      rawArchiveOf(other.id, slackEvent('Ev_a2'), OTHER_HELD_TENANT),
      deliveryHold('sig-a'),
    ),
  );
  expect(stopped).toBe(true);
  expect(await seenOf(events, 'Ev_a2')).toBe(false);
  expect(await keptOf(store, line)).toBe('');
  const rawKinds = (await store.entriesByIds([other.id], OTHER_HELD_TENANT)).map((row) => row.kind);
  expect(rawKinds.join()).toBe('raw');
}

async function expectDuplicateHolds(
  expect: Expect,
  { held, events, store }: HeldStore,
): Promise<void> {
  const first = rawRow('first under the event', HELD_TENANT);
  const again = rawRow('second under the same event', HELD_TENANT);
  const third = rawRow('third under a new event', HELD_TENANT);
  const written = await held.writeConnectorEntry(
    { entry: first, actor: CONNECTOR_ACTOR, event: slackEvent('Ev_d') },
    deliveryHold('sig-d1'),
  );
  expect(JSON.stringify(written)).toBe('{"outcome":"written"}');
  expect(await seenOf(events, 'Ev_d')).toBe(true);
  const duplicate = await held.writeConnectorEntry(
    { entry: again, actor: CONNECTOR_ACTOR, event: slackEvent('Ev_d') },
    deliveryHold('sig-d2'),
  );
  expect(duplicate.outcome).toBe('duplicate');
  expect(duplicate.outcome === 'duplicate' ? duplicate.memoryId : undefined).toBe(first.id);
  expect(await isFree(events, 'sig-d2')).toBe(false);
  const stopped = await refusedAsHeld(() =>
    held.writeConnectorEntry(
      { entry: third, actor: CONNECTOR_ACTOR, event: slackEvent('Ev_d3') },
      deliveryHold('sig-d2'),
    ),
  );
  expect(stopped).toBe(true);
  expect(await seenOf(events, 'Ev_d3')).toBe(false);
  expect(await keptOf(store, first, again, third)).toBe(first.id);
}

async function expectFailedWritesFree(
  expect: Expect,
  { held, events, store }: HeldStore,
): Promise<void> {
  const owned = rawRow('held by another tenant', OTHER_HELD_TENANT);
  await store.entryWrites.writeEntry({ entry: owned, actor: 'conformance' });
  const clash = { ...rawRow('under the id another tenant holds', HELD_TENANT), id: owned.id };
  const refused = await failureOf(() =>
    held.writeConnectorEntry(
      { entry: clash, actor: CONNECTOR_ACTOR, event: slackEvent('Ev_c') },
      deliveryHold('sig-c'),
    ),
  );
  expect(refused?.startsWith('ConflictError: ')).toBe(true);
  expect(await isFree(events, 'sig-c')).toBe(true);
  const missing = await failureOf(() =>
    held.archiveConnectorEntry(
      rawArchiveOf('mem_missing', slackEvent('Ev_n')),
      deliveryHold('sig-n'),
    ),
  );
  expect(missing?.startsWith('NotFoundError: ')).toBe(true);
  expect(await isFree(events, 'sig-n')).toBe(true);
}

function heldWriteChecks(
  { describe, it, expect }: ConformanceRunner,
  open: () => Promise<HippoStore> | HippoStore,
): void {
  describe('store conformance: held writes', () => {
    it('takes the hold in the write, and a held key stops each write with DeliveryHeldError', () =>
      withHeldStore(open, async (parts) => {
        await expectWriteHolds(expect, parts);
        await expectMarkHolds(expect, parts);
        await expectParkHolds(expect, parts);
        await expectArchiveHolds(expect, parts);
      }));

    it('takes the hold on a write that answers duplicate, so a copy under the same key is held', () =>
      withHeldStore(open, (parts) => expectDuplicateHolds(expect, parts)));

    it('takes no hold when the write fails', () =>
      withHeldStore(open, (parts) => expectFailedWritesFree(expect, parts)));
  });
}

function briefReceiptChecks(
  { describe, it, expect }: ConformanceRunner,
  open: () => Promise<HippoStore> | HippoStore,
): void {
  describe('store conformance: brief receipts', () => {
    it("gives each receipt its memory's tags, so a brief keeps the untrusted mark", () =>
      withStore(open, async (store) => {
        if (!hasGroup(store, 'objects')) return;
        const row = createMemory(
          'conformance receipt',
          { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, tenantId: 'conf-brief', tags: ['path:conf'] },
          new Date(AT),
        );
        await store.entryWrites.writeEntry({ entry: row, actor: 'conformance' });
        const receipts = await store.objects.briefReceipts('conf-brief', 'path:conf', 5);
        expect(JSON.stringify(receipts.map((r) => r.tags))).toBe('[["path:conf"]]');
      }));
  });
}

/** A topic summary over one fact, written through the port. */
async function seedTree(store: HippoStore, name: string) {
  const row = (content: string, tags: string[], dagLevel: number) => {
    const opts = {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      tenantId: 'conf-tree',
      tags,
      dagLevel,
    };
    return createMemory(content, opts, new Date(AT));
  };
  const summary = row(`conformance summary ${name}`, ['dag-summary'], 2);
  const fact = { ...row(`conformance fact ${name}`, ['extracted'], 1), dagParentId: summary.id };
  await store.entryWrites.writeEntry({ entry: summary, actor: 'conformance' });
  await store.entryWrites.writeEntry({ entry: fact, actor: 'conformance' });
  return { summary, fact };
}

function forgetSummary(store: HippoStore, id: string) {
  const removal = { tenantId: 'conf-tree', id, actor: 'conformance', ownScope: null };
  return store.entryWrites.forget({ ...removal, role: 'admin' });
}

function summaryLinkChecks(
  { describe, it, expect }: ConformanceRunner,
  open: () => Promise<HippoStore> | HippoStore,
): void {
  describe('store conformance: summary links', () => {
    it("clears the link of every row under a deleted summary, in the delete's own write", () =>
      withStore(open, async (store) => {
        const { summary, fact } = await seedTree(store, 'live');
        await forgetSummary(store, summary.id);
        const [kept] = await store.entriesByIds([fact.id], fact.tenantId);
        expect(kept?.content).toBe(fact.content);
        expect(kept?.dagParentId ?? null).toBe(null);
      }));

    it('keeps dagParentId on a dormant row, and clears it when the summary is deleted', () =>
      withStore(open, async (store) => {
        if (!hasGroup(store, 'consolidation') || !hasGroup(store, 'dormant')) return;
        const { summary, fact } = await seedTree(store, 'dormant');
        const move = { entry: fact, strength: 0.01, reason: 'decay' as const, dormantAt: AT };
        const component = { refreshes: [], writes: [], deletes: [], dormant: [move] };
        await store.consolidation.commit({
          flush: { components: [component], snapshot: new Map() },
          expireBefore: null,
          dryRun: false,
          holdMs: 0,
        });
        const parentOf = async () => {
          const opts = { id: fact.id, limit: 1 };
          const [row] = await store.dormant.list(fact.tenantId, null, opts);
          return row?.dagParentId ?? null;
        };
        expect(await parentOf()).toBe(summary.id);
        await forgetSummary(store, summary.id);
        expect(await parentOf()).toBe(null);
      }));
  });
}

function madeRow(content: string, over: Partial<MemoryEntry> = {}): MemoryEntry {
  const options = { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, tenantId: 'conf-made' };
  return { ...createMemory(content, options, new Date(AT)), ...over };
}

const idOf = (entry: MemoryEntry): string => entry.id;
const sameRows = (some: readonly MemoryEntry[], rows: readonly MemoryEntry[]): boolean =>
  some.length === rows.length && rows.every(({ id }) => some.map(idOf).includes(id));

async function writeAll(store: HippoStore, rows: readonly MemoryEntry[]): Promise<void> {
  for (const entry of rows) await store.entryWrites.writeEntry({ entry, actor: 'conformance' });
}

function madeRowChecks(
  { describe, it, expect }: ConformanceRunner,
  open: () => Promise<HippoStore> | HippoStore,
): void {
  const by = { tenantId: 'conf-made', actor: 'conf', ownScope: null, role: 'admin' } as const;
  describe('store conformance: rows made from a memory', () => {
    it('removes a merged row and each fact with the memory they came from', () =>
      withStore(open, async (store) => {
        const gone = madeRow('conformance deploys on monday');
        const other = madeRow('conformance deploys');
        const merged = madeRow(mergedText(mergedHeader(2), [gone.content, other.content]), {
          source: 'consolidation',
          parents: [gone.id, other.id],
        });
        const theirs = { ...merged, id: `${merged.id}_theirs`, scope: 'personal:private:conf-bob' };
        const fact = madeRow('conformance fact', { tags: ['extracted'], extractedFrom: gone.id });
        const rows = [gone, other, merged, fact, theirs];
        await writeAll(store, rows);
        const removal = { ...by, id: gone.id };
        const done = await store.entryWrites.remove?.(removal);
        if (done) expect(sameRows(done.alongside, [merged, fact])).toBe(true);
        else await store.entryWrites.forget(removal);
        const left = await store.entriesByIds(rows.map(idOf), 'conf-made');
        expect(sameRows(left, [other, theirs])).toBe(true);
      }));
    it('leaves what a person pinned or reworded when no person asked for the removal', () =>
      withStore(open, async (store) => {
        const note = madeRow('conformance note', { kind: 'raw' });
        const merge = { source: 'consolidation', parents: [note.id] };
        const theirs = [
          madeRow('conformance pin', { extractedFrom: note.id, pinned: true }),
          madeRow(mergedText(mergedHeader(1), [note.content]), { ...merge, pinned: true }),
          madeRow('conformance own words', { ...merge, confidence: 'inferred' }),
        ];
        await writeAll(store, [note, ...theirs]);
        await store.entryWrites.archiveRaw({ ...by, id: note.id, reason: 'moved', unasked: true });
        const left = await store.entriesByIds([note, ...theirs].map(idOf), 'conf-made');
        expect(sameRows(left, theirs)).toBe(true);
      }));
  });
}

const CONF_QUERY = 'billing export';
const CONF_NOTE = 'the billing export of this project keeps two decimal places in each row';

function projectRow(content: string, over: Partial<MemoryEntry>): MemoryEntry {
  const options = { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, tenantId: 'conf-recall' };
  return { ...createMemory(content, options, new Date(AT)), originProject: null, ...over };
}

/** Writes `rows`, then answers what a recall search in project `conf` finds. */
async function searchProject(store: HippoStore, rows: MemoryEntry[], ownProjectOnly: boolean) {
  // One write where the store has the batch; 250 single writes come close to a test timeout.
  if (store.lessonWrites) {
    await store.lessonWrites.writeTogether(rows);
  } else {
    await writeAll(store, rows);
  }
  const found = await store.searchRecallEntries(CONF_QUERY, {
    limit: 200,
    tenantId: 'conf-recall',
    explicitScopeMode: 'exact',
    includeSuperseded: false,
    originProjects: ['conf'],
    ownScope: undefined,
    ownProjectOnly,
  });
  return found.map((e) => e.content);
}

function projectRecallChecks(
  { describe, it, expect }: ConformanceRunner,
  open: () => Promise<HippoStore> | HippoStore,
): void {
  const channel = { scope: 'slack:public:C1', tags: ['source:slack'] };
  describe('store conformance: project recall', () => {
    it('finds a public connector row in a project, and no untagged row under that scope', () =>
      withStore(open, async (store) => {
        const rows = [
          projectRow('billing export said in a public channel', channel),
          projectRow('billing export a person filed under that scope', { scope: channel.scope }),
        ];
        expect((await searchProject(store, rows, false)).join()).toBe(rows[0].content);
      }));

    it("keeps the project's note behind 250 public rows in a context search", () =>
      withStore(open, async (store) => {
        const chatter = Array.from({ length: 250 }, (_, i) =>
          projectRow(`billing export ${i}`, channel),
        );
        const rows = [...chatter, projectRow(CONF_NOTE, { originProject: 'conf' })];
        expect((await searchProject(store, rows, true)).join()).toBe(CONF_NOTE);
      }));
  });
}

/** Registers the checks every store must pass on its required groups; `open` gives a fresh,
 * empty store for each. A store that sets `heldWrites` also passes the checks on its four held
 * writes. */
export function runStoreConformance(
  runner: ConformanceRunner,
  open: () => Promise<HippoStore> | HippoStore,
): void {
  const { describe, it, expect } = runner;

  describe('store conformance: key writes', () => {
    it('reads a minted key back under its tenant, live', () =>
      withStore(open, async (store) => {
        const key = newKey('acme');
        await store.keyWrites.changeApiKey('create', { key, actor: 'conformance', metadata: {} });
        const found = await store.findApiKey(key.keyId);
        expect(found?.tenantId).toBe('acme');
        expect(found?.revokedAt).toBe(null);
      }));

    it('revokes at the given time and keeps that first time on a second revoke', () =>
      withStore(open, async (store) => {
        const key = newKey('acme');
        await store.keyWrites.changeApiKey('create', { key, actor: 'conformance', metadata: {} });
        expect(await revoke(store, { tenantId: 'acme', keyId: key.keyId, at: AT })).toBe(AT);
        expect(await revoke(store, { tenantId: 'acme', keyId: key.keyId, at: LATER })).toBe(AT);
        expect((await store.findApiKey(key.keyId))?.revokedAt).toBe(AT);
      }));

    it("answers another tenant's key as unknown and leaves it live", () =>
      withStore(open, async (store) => {
        const key = newKey('globex');
        await store.keyWrites.changeApiKey('create', { key, actor: 'conformance', metadata: {} });
        const failure = await failureOf(() =>
          revoke(store, { tenantId: 'acme', keyId: key.keyId, at: AT }),
        );
        expect(failure).toBe(`${NotFoundError.name}: Unknown key_id: ${key.keyId}`);
        expect((await store.findApiKey(key.keyId))?.revokedAt).toBe(null);
      }));
  });

  auditReadChecks(runner, open);
  auditActorChecks(runner, open);
  heldWriteChecks(runner, open);
  briefReceiptChecks(runner, open);
  summaryLinkChecks(runner, open);
  madeRowChecks(runner, open);
  projectRecallChecks(runner, open);
  forgottenChecks(runner, (run) => withStore(open, run));
}
