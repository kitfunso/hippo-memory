// The store-kit suite an add-on runs against its own HippoStore. It takes the test runner's
// describe, it and expect, so the package imports no test framework.
import { NotFoundError } from '../base/errors/api-errors.js';
import type { HippoStore } from '../base/ports/store-index.js';
import type { AuditOp } from '../base/records/audit-ops.js';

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

const AUDIT_ROWS: readonly (readonly [string, string, AuditOp, string])[] = [
  ['conf-a', 'conformance:a', 'remember', 't1'],
  ['conf-a', 'conformance:a', 'forget', 't2'],
  ['conf-a', 'conformance:b', 'remember', 't3'],
  ['conf-a', 'conformance:a', 'remember', 't4'],
  ['conf-a', 'conformance:b', 'recall', 't5'],
  ['conf-b', 'conformance:a', 'remember', 't6'],
  ['conf-a', 'Conformance:A', 'remember', 't7'],
];

async function seedAuditRows(store: HippoStore) {
  for (const [tenantId, actor, op, targetId] of AUDIT_ROWS) {
    await store.appendAuditEvents([{ tenantId, actor, op, targetId }]);
  }
}

const targetsOf = (rows: readonly { targetId: string | null }[]) =>
  JSON.stringify(rows.map((row) => row.targetId));

function auditReadChecks(
  { describe, it, expect }: ConformanceRunner,
  open: () => Promise<HippoStore> | HippoStore,
): void {
  describe('store conformance: audit reads', () => {
    it('reads only the rows the actor wrote in the asking tenant, newest first', () =>
      withStore(open, async (store) => {
        await seedAuditRows(store);
        const mine = await store.auditLog.listAuditEvents({
          tenantId: 'conf-a',
          actor: 'conformance:a',
        });
        expect(targetsOf(mine)).toBe('["t4","t2","t1"]');
      }));

    it('narrows by op as well as by actor', () =>
      withStore(open, async (store) => {
        await seedAuditRows(store);
        const remembered = await store.auditLog.listAuditEvents({
          tenantId: 'conf-a',
          actor: 'conformance:a',
          op: 'remember',
        });
        expect(targetsOf(remembered)).toBe('["t4","t1"]');
      }));

    it('counts the limit over the actor rows alone, and resumes below a position', () =>
      withStore(open, async (store) => {
        await seedAuditRows(store);
        const query = { tenantId: 'conf-a', actor: 'conformance:a', limit: 1 };
        const first = await store.auditLog.listAuditEvents(query);
        expect(targetsOf(first)).toBe('["t4"]');
        const last = first[0];
        const second = await store.auditLog.listAuditEvents({
          ...query,
          after: last === undefined ? undefined : { key: last.ts, id: last.id },
        });
        expect(targetsOf(second)).toBe('["t2"]');
      }));
  });
}

async function expectResumeAtMissingRows(
  store: HippoStore,
  expect: ConformanceRunner['expect'],
): Promise<void> {
  const all = await store.auditLog.listAuditEvents({ tenantId: 'conf-a' });
  const other = await store.auditLog.listAuditEvents({ tenantId: 'conf-b' });
  const mineAll = await store.auditLog.listAuditEvents({
    tenantId: 'conf-a',
    actor: 'conformance:a',
  });
  const ids = [...all, ...other].map((row) => row.id);
  const high = Math.max(...ids) + 1_000_000;
  const low = Math.min(...ids) - 1;
  expect(ids.includes(high)).toBe(false);
  expect(ids.includes(low)).toBe(false);
  const key = all.find((row) => row.targetId === 't4')?.ts ?? '';
  const below = <R extends { ts: string; id: number }>(rows: readonly R[], id: number): R[] =>
    rows.filter((row) => row.ts < key || (row.ts === key && row.id < id));
  expect(below(all, high).length > 0).toBe(true);
  expect(below(mineAll, high).length > 0).toBe(true);
  expect(below(all, low).length < all.length).toBe(true);
  expect(below(mineAll, low).length < mineAll.length).toBe(true);
  for (const id of [high, low]) {
    const after = { key, id };
    const admin = await store.auditLog.listAuditEvents({ tenantId: 'conf-a', after });
    expect(targetsOf(admin)).toBe(targetsOf(below(all, id)));
    const mine = await store.auditLog.listAuditEvents({
      tenantId: 'conf-a',
      actor: 'conformance:a',
      after,
    });
    expect(targetsOf(mine)).toBe(targetsOf(below(mineAll, id)));
  }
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

    it('resumes below a position whose id names no row, for an admin read and for an actor read', () =>
      withStore(open, async (store) => {
        await seedAuditRows(store);
        await expectResumeAtMissingRows(store, expect);
      }));
  });
}

/** Registers the checks every store must pass on its required groups; `open` gives a fresh,
 * empty store for each. */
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
}
