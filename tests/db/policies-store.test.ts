/**
 * E2 policy first-class object (bi-temporal-first) - store-layer tests.
 * Docs: docs/plans/2026-05-30-e2-policy-object.md
 *
 * Covers what only policies have; the shared lifecycle rules run per kind in typed-object-store.test.ts.
 * 1. savePolicy creates memory + policies row (+ policy_create audit); v1; valid_from defaults to now; valid_to null
 * 2. savePolicy with explicit from/to; memory content has name + text + range
 * 3. status filters
 * 4. DATE validation: inverted valid_to rejected (writes nothing); malformed rejected; overflow rolls; default now
 * 5. normalizePolicyDate canonicalization (date-only -> midnight Z; invalid throws)
 * 6. AS-OF query: half-open boundary; open-ended; name filter; excludes superseded/not-yet/expired
 * 7. CRIT regression: a date-only valid_from is returned by a date-only as-of for the same day (normalization)
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { closeObject } from '../../src/domain/objects/lifecycle.js';
import { CLI_ACTOR } from '../../src/base/scope/actor.js';
import { openHippoDb, closeHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { POLICY, policiesAsOf } from '../../src/domain/objects/policies.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadConfig } from '../../src/host/config-file.js';
import { savePolicy } from '../../src/entry/testing.js';
import { evalNow } from '../../src/infra/eval-switches.js';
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

  it('as-of excludes closed policies (transaction-time-travel deferred)', async () => {
    const p = await savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
      policyName: 'Cl',
      policyText: 'x',
      validFrom: '2026-01-01',
    });
    await closeObject(objectsAt(home), POLICY, { tenantId: 'default', id: p.id, actor: CLI_ACTOR, now: evalNow() });
    expect((await policiesAsOf(objectsAt(home), 'default', '2026-06-01', { name: 'Cl' })).length).toBe(0);
  });

  it('as-of drops a version once any later one has started, not only its direct successor', async () => {
    const save = (policyText: string, validFrom: string, supersedesPolicyId?: number) =>
      savePolicy(objectsAt(home), loadConfig(home).defaultHalfLifeDays, 'default', {
        policyName: 'Chain',
        policyText,
        validFrom,
        supersedesPolicyId,
      });
    const first = await save('one', '2026-01-01');
    const planned = await save('two', '2030-01-01', first.id);
    await save('three', '2026-03-01', planned.id);
    const at = async (day: string) =>
      (await policiesAsOf(objectsAt(home), 'default', day, { name: 'Chain' })).map((p) => p.policyText);
    expect(await at('2026-02-01')).toEqual(['one']);
    expect(await at('2026-06-01')).toEqual(['three']);
  });
});
