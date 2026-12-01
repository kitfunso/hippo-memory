import { describe, it, expect, beforeEach } from 'vitest';
import { openHippoDb, closeHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { POLICY, loadPolicies, policiesAsOf, normalizePolicyDate } from '../../src/domain/objects/policies.js';
import { closeObject } from '../../src/domain/objects/lifecycle.js';
import { CLI_ACTOR } from '../../src/base/scope/actor.js';
import { evalNow } from '../../src/infra/eval-switches.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadConfig } from '../../src/host/config-file.js';
import { savePolicy } from '../../src/entry/testing.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { objectsAt } = sessionPerTest();

/** Query a single row from the hippo SQLite handle. */
function queryOne<T>(db: DatabaseSyncLike, sql: string, ...params: unknown[]): T | undefined {
  // SAFETY: sql is a literal SELECT against known hippo schema columns; the
  // row shape is declared by the generic type argument at each call site and
  // checked immediately by the assertions that follow.
  return db.prepare(sql).get(...params) as T | undefined;
}

function countRows(home: string, table: string): number {
  const db = openHippoDb(home);
  try {
    // SAFETY: table is always one of this test file's own literal SQL
    // identifiers, never external input.
    return queryOne<{ c: number }>(db, `SELECT COUNT(*) as c FROM ${table}`)!.c;
  } finally {
    closeHippoDb(db);
  }
}

describe('policies store (bi-temporal first-class object)', () => {
  let home: string;
  beforeEach(() => {
    home = makeRoot('policies');
  });

  it('status filters; status active', async () => {
    const a = await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
      policyName: 'a',
      policyText: 'x',
    });
    const b = await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
      policyName: 'b',
      policyText: 'x',
    });
    const c = await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
      policyName: 'c',
      policyText: 'x',
    });
    await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
      policyName: 'b',
      policyText: 'x2',
      supersedesPolicyId: b.id,
    });
    await closeObject(objectsAt(home), POLICY, { tenantId: 'default', id: c.id, actor: CLI_ACTOR, now: evalNow() });
    const active = await loadPolicies(objectsAt(home), 'default', { status: 'active' });
    expect(active.some((x) => x.id === a.id)).toBe(true);
    expect(active.some((x) => x.id === b.id)).toBe(false);
    expect(active.some((x) => x.id === c.id)).toBe(false);
    expect((await loadPolicies(objectsAt(home), 'default', { status: 'closed' })).map((x) => x.id)).toEqual([c.id]);
    expect((await loadPolicies(objectsAt(home), 'default')).length).toBe(4);
  });

  it('date validation: inverted rejected (writes nothing); malformed rejected; overflow rolls', async () => {
    const p0 = countRows(home, 'policies');
    await expect(
      savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
        policyName: 'Inv',
        policyText: 'x',
        validFrom: '2026-06-01',
        validTo: '2026-01-01',
      }),
    ).rejects.toThrow(/must be strictly after/);
    await expect(
      savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
        policyName: 'Inv',
        policyText: 'x',
        validFrom: '2026-01-01',
        validTo: '2026-01-01',
      }),
    ).rejects.toThrow(/must be strictly after/);
    await expect(
      savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
        policyName: 'Bad',
        policyText: 'x',
        validFrom: 'not-a-date',
      }),
    ).rejects.toThrow(/invalid valid_from/);
    expect(countRows(home, 'policies')).toBe(p0); // nothing persisted on any rejection
    // overflow rolls forward (JS Date), accepted + canonical
    const roll = await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
      policyName: 'Roll',
      policyText: 'x',
      validFrom: '2026-02-30',
    });
    expect(roll.validFrom).toBe('2026-03-02T00:00:00.000Z');
  });

  it('normalizePolicyDate canonicalizes date-only to midnight Z; throws on garbage', () => {
    expect(normalizePolicyDate('2026-01-01')).toBe('2026-01-01T00:00:00.000Z');
    expect(normalizePolicyDate('2026-01-01T14:23:00.000Z')).toBe('2026-01-01T14:23:00.000Z');
    expect(() => normalizePolicyDate('garbage')).toThrow(/invalid date/);
  });

  it('as-of query: half-open boundary; open-ended; name filter; excludes superseded/not-yet/expired', async () => {
    // Windowed policy [2026-01-01, 2026-06-01)
    await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
      policyName: 'W',
      policyText: 'win',
      validFrom: '2026-01-01',
      validTo: '2026-06-01',
    });
    // Open-ended from 2026-03-01
    await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
      policyName: 'O',
      policyText: 'open',
      validFrom: '2026-03-01',
    });

    // mid-window: both? W is in force (Jan-Jun), O in force (Mar onward) at 2026-04-01
    const apr = (await policiesAsOf(objectsAt(home), 'default', '2026-04-01')).map((x) => x.policyName).sort();
    expect(apr).toEqual(['O', 'W']);
    // before any: 2025-12-01 -> none
    expect((await policiesAsOf(objectsAt(home), 'default', '2025-12-01')).length).toBe(0);
    // == valid_from boundary IS in force
    expect((await policiesAsOf(objectsAt(home), 'default', '2026-01-01', { name: 'W' })).length).toBe(1);
    // == valid_to boundary is NOT in force (half-open)
    expect((await policiesAsOf(objectsAt(home), 'default', '2026-06-01', { name: 'W' })).length).toBe(0);
    // just before valid_to IS in force
    expect((await policiesAsOf(objectsAt(home), 'default', '2026-05-31', { name: 'W' })).length).toBe(1);
    // name filter
    expect(
      (await policiesAsOf(objectsAt(home), 'default', '2026-04-01', { name: 'O' })).map((x) => x.policyName),
    ).toEqual(['O']);

    // superseded rows excluded: supersede W, the superseded row must not appear
    const wRows = (await loadPolicies(objectsAt(home), 'default', { status: 'active' })).filter(
      (x) => x.policyName === 'W',
    );
    await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
      policyName: 'W',
      policyText: 'win2',
      validFrom: '2026-01-01',
      validTo: '2026-06-01',
      supersedesPolicyId: wRows[0].id,
    });
    const aprAfter = await policiesAsOf(objectsAt(home), 'default', '2026-04-01', { name: 'W' });
    expect(aprAfter.length).toBe(1); // only the active successor, not the superseded original
    expect(aprAfter[0].version).toBe(2);
  });

  it('as-of returns a historically-valid superseded version', async () => {
    // v1 valid Jan-Dec, superseded in May by a successor effective from May.
    const v1 = await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
      policyName: 'Hist',
      policyText: 'jan rule',
      validFrom: '2026-01-01',
      validTo: '2026-12-01',
    });
    await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
      policyName: 'Hist',
      policyText: 'may rule',
      validFrom: '2026-05-01',
      validTo: '2026-12-01',
      supersedesPolicyId: v1.id,
    });
    // asof March: v1 was in force then; its successor (May) was not yet effective -> v1
    const march = await policiesAsOf(objectsAt(home), 'default', '2026-03-01', { name: 'Hist' });
    expect(march.length).toBe(1);
    expect(march[0].version).toBe(1);
    expect(march[0].status).toBe('superseded');
    // asof May 15: successor is now effective -> v2 only (v1 shadowed)
    const may = await policiesAsOf(objectsAt(home), 'default', '2026-05-15', { name: 'Hist' });
    expect(may.length).toBe(1);
    expect(may[0].version).toBe(2);
    expect(may[0].status).toBe('active');
  });

  it('as-of excludes closed policies (transaction-time-travel deferred)', async () => {
    const p = await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
      policyName: 'Cl',
      policyText: 'x',
      validFrom: '2026-01-01',
    });
    await closeObject(objectsAt(home), POLICY, { tenantId: 'default', id: p.id, actor: CLI_ACTOR, now: evalNow() });
    expect((await policiesAsOf(objectsAt(home), 'default', '2026-06-01', { name: 'Cl' })).length).toBe(0);
  });

  it('read-side date-only as-of resolves to end-of-day so a same-day policy is in force', async () => {
    const before = new Date().toISOString();
    const p = await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
      policyName: 'Today',
      policyText: 'x',
    });
    // valid_from is the honest creation instant, NOT backdated to midnight.
    expect(p.validFrom >= before).toBe(true);
    const today = new Date().toISOString().slice(0, 10);
    // a date-only as-of for today resolves to end-of-day, so a policy created
    // earlier today IS in force.
    expect((await policiesAsOf(objectsAt(home), 'default', today, { name: 'Today' })).length).toBe(1);
    // a precise as-of clearly BEFORE creation correctly excludes it (honest).
    expect((await policiesAsOf(objectsAt(home), 'default', '2020-01-01T00:00:00.000Z', { name: 'Today' })).length).toBe(
      0,
    );
  });
});
