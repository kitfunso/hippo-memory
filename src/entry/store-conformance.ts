// The store-kit suite an add-on runs against its own HippoStore. It takes the test runner's
// describe, it and expect, so the package imports no test framework.
import { NotFoundError } from '../base/errors/api-errors.js';
import type { HippoStore } from '../base/ports/store-index.js';
import type { AuditEvent } from '../base/ports/store/types.js';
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
  });
}

const PAGED = 'conf-p';
const WAVES = ['w1', 'w2', 'w3'] as const;

const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

async function seedWaves(store: HippoStore): Promise<readonly AuditEvent[]> {
  for (const wave of WAVES) {
    await store.appendAuditEvents(
      ['a', 'b', 'c'].map((suffix) => ({
        tenantId: PAGED,
        actor: 'conformance:p',
        op: 'remember' as const,
        targetId: `${wave}${suffix}`,
      })),
    );
    await pause();
  }
  return store.auditLog.listAuditEvents({ tenantId: PAGED });
}

function instantOf(rows: readonly AuditEvent[]): string {
  const stamps = [...new Set(rows.map((row) => row.ts))];
  return stamps[Math.floor(stamps.length / 2)] ?? '';
}

function auditPositionChecks(
  { describe, it, expect }: ConformanceRunner,
  open: () => Promise<HippoStore> | HippoStore,
): void {
  describe('store conformance: audit positions that match no row', () => {
    it('reads every row at a timestamp and below from a position above any row id', () =>
      withStore(open, async (store) => {
        const rows = await seedWaves(store);
        const at = instantOf(rows);
        const read = await store.auditLog.listAuditEvents({
          tenantId: PAGED,
          after: { key: at, id: Number.MAX_SAFE_INTEGER },
        });
        expect(targetsOf(read)).toBe(targetsOf(rows.filter((row) => row.ts <= at)));
      }));

    it('reads only the rows below a timestamp from a position under any row id', () =>
      withStore(open, async (store) => {
        const rows = await seedWaves(store);
        const at = instantOf(rows);
        const read = await store.auditLog.listAuditEvents({
          tenantId: PAGED,
          after: { key: at, id: 0 },
        });
        expect(targetsOf(read)).toBe(targetsOf(rows.filter((row) => row.ts < at)));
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
  auditPositionChecks(runner, open);
}
