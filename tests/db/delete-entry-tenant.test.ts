// The delete core takes the tenant it acts for, so a caller that skipped its own reach check still cannot remove
// another tenant's row.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openHippoDb, type DatabaseSyncLike, closeHippoDb } from '../../src/db/index.js';
import { deleteEntryCore } from '../../src/store/sqlite/entries/delete-and-batch.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';
import { arr, both, forAll, pick } from '../_helpers/property.js';

let root: string;
let db: DatabaseSyncLike;
const entry = createMemory('tenant a keeps this', { tenantId: 'tenant-a' });

beforeEach(() => {
  root = makeRoot('delete-tenant');
  initTestStore(root);
  writeEntry(root, entry);
  db = openHippoDb(root);
});

afterEach(() => {
  closeHippoDb(db);
});

// SAFETY: COUNT(*) AS n always returns one row with a numeric n.
const held = (): number =>
  Number((db.prepare('SELECT COUNT(*) AS n FROM memories WHERE id = ?').get(entry.id) as { n: number }).n);

it("leaves another tenant's row and answers as missing", () => {
  expect(deleteEntryCore(db, entry.id, 'tenant-b', { actor: 'test' })).toBeNull();
  expect(held()).toBe(1);
});

it('removes the row for its own tenant', () => {
  expect(deleteEntryCore(db, entry.id, 'tenant-a', { actor: 'test' })).toEqual({
    tenantId: 'tenant-a',
    dagParentId: null,
  });
  expect(held()).toBe(0);
});

it('removes a row exactly when the tenant it acts for holds it, for any rows and tenants', async () => {
  const tenants = ['tenant-a', 'tenant-b', 'default'];
  const pairs = arr(both(pick(tenants), pick(tenants)), 1, 6);
  let made = 0;
  await forAll(0x0943, 30, pairs, (list) => {
    for (const [holder, actor] of list) {
      const row = createMemory(`row ${made++} held by ${holder}`, { tenantId: holder });
      writeEntry(root, row);
      const removed = deleteEntryCore(db, row.id, actor, { actor: 'test' });
      expect(removed).toEqual(holder === actor ? { tenantId: holder, dagParentId: null } : null);
      const left = db.prepare('SELECT COUNT(*) AS n FROM memories WHERE id = ?').get(row.id);
      expect(left).toEqual({ n: holder === actor ? 0 : 1 });
    }
  });
});
