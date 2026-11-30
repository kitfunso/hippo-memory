import { describe, expect, it } from 'vitest';
import { ConflictError } from '../../src/base/errors/api-errors.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { both, forAll, map, str } from '../_helpers/property.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { writeEntry, sessionDb } = sessionPerTest();

const TENANTS = map(both(str('abc', 1, 3), str('abc', 1, 3)), ([holder, other]) => ({
  holder: `t-${holder}`,
  other: holder === other ? `u-${other}` : `t-${other}`,
}));

interface HeldRow {
  readonly tenant_id: string;
  readonly content: string;
  readonly strength: number;
}

describe('a write of an id another tenant holds', () => {
  it('is refused and leaves the holder row as it was, for any two tenants', async () => {
    const home = makeRoot('cross-tenant-id-property');
    let written = 0;
    await forAll(0x1025, 40, TENANTS, async ({ holder, other }) => {
      const held = createMemory(`held row ${written++}`, { tenantId: holder });
      writeEntry(home, held);
      const intruder = { ...held, tenantId: other, content: 'taken over', strength: 0.123 };
      expect(() => writeEntry(home, intruder)).toThrow(ConflictError);
      // SAFETY: the SELECT names exactly these three columns.
      const row = sessionDb(home)
        .prepare('SELECT tenant_id, content, strength FROM memories WHERE id = ?')
        .get(held.id) as HeldRow | undefined;
      expect(row).toEqual({ tenant_id: holder, content: held.content, strength: held.strength });
    });
  });
});
