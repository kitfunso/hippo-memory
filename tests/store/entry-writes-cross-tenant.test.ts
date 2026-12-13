// Every hippo.db write path refuses an id another tenant holds and leaves that tenant's row as it was.
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import { ConflictError } from '../../src/base/errors/api-errors.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import {
  writeEntriesSkippingRejected,
  writeEntriesTogether,
  writeEntryOn,
  writeEntryDbOnly,
  writePromotedEntry,
} from '../../src/store/sqlite/entries/entry-writes.js';
import { onHandle } from '../../src/store/sqlite/runtime/handles.js';
import { storeFilesOf } from '../_helpers/env-global-opens.js';
import type { StoreFiles } from '../../src/store/sqlite/runtime/open.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot, openStoreAt } from '../_helpers/make-root.js';
import { both, forAll, map, str } from '../_helpers/property.js';

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// SAFETY: the SELECT below names exactly these three columns.
type Row = { tenant_id: string; content: string; strength: number };
const rowOf = (db: DatabaseSyncLike, id: string) =>
  db.prepare('SELECT tenant_id, content, strength FROM memories WHERE id = ?').get(id) as Row | undefined;

const TENANTS = map(both(str('abc', 1, 3), str('abc', 1, 3)), ([holder, other]) => ({
  holder: `t-${holder}`,
  other: holder === other ? `u-${other}` : `t-${other}`,
}));

function intruderOf(a: MemoryEntry): MemoryEntry {
  return { ...a, tenantId: 'tenant-b', content: 'taken over', strength: 0.123 };
}

function withHeldRow(run: (db: DatabaseSyncLike, files: StoreFiles, a: MemoryEntry, b: MemoryEntry) => void): void {
  const root = makeRoot('entry-writes-cross-tenant');
  roots.push(root);
  const a = createMemory('tenant a row', { tenantId: 'tenant-a' });
  onHandle(
    root,
    (db) => {
      writeEntryDbOnly(db, a);
      run(db, storeFilesOf(root), a, intruderOf(a));
      expect(rowOf(db, a.id)).toEqual({
        tenant_id: 'tenant-a',
        content: 'tenant a row',
        strength: a.strength,
      });
    },
    openStoreAt,
  );
}

describe('a write of an id another tenant holds', () => {
  it('is refused by writeEntry', () => {
    withHeldRow((db, files, _a, b) => expect(() => writeEntryOn(db, files, b)).toThrow(ConflictError));
  });

  it('is refused by writePromotedEntry', () => {
    withHeldRow((db, files, a, b) =>
      expect(() => writePromotedEntry(db, files, b, { sourceId: a.id })).toThrow(ConflictError),
    );
  });

  it('is refused and leaves the holder row as it was, for any two tenants', async () => {
    const root = makeRoot('entry-writes-cross-tenant-property');
    roots.push(root);
    let written = 0;
    await forAll(0x1025, 40, TENANTS, ({ holder, other }) => {
      const held = createMemory(`held row ${written++}`, { tenantId: holder });
      onHandle(
        root,
        (db) => {
          writeEntryDbOnly(db, held);
          const intruder = { ...intruderOf(held), tenantId: other };
          expect(() => writeEntryOn(db, storeFilesOf(root), intruder)).toThrow(ConflictError);
          expect(rowOf(db, held.id)).toEqual({ tenant_id: holder, content: held.content, strength: held.strength });
        },
        openStoreAt,
      );
    });
  });

  it('fails writeEntriesTogether whole, so a clean row beside it does not land', () => {
    withHeldRow((db, files, _a, b) => {
      const clean = createMemory('clean row', { tenantId: 'tenant-b' });
      expect(() => writeEntriesTogether(db, files, [clean, b])).toThrow(ConflictError);
      expect(rowOf(db, clean.id)).toBeUndefined();
    });
  });

  it('is skipped by writeEntriesSkippingRejected while the rest of the batch lands', () => {
    withHeldRow((db, files, _a, b) => {
      const clean = createMemory('clean row', { tenantId: 'tenant-b' });
      const put: boolean[] = [];
      const count = writeEntriesSkippingRejected(db, files, (write) => {
        put.push(write(b), write(clean));
      });
      expect(put).toEqual([false, true]);
      expect(count).toBe(1);
      expect(rowOf(db, clean.id)?.tenant_id).toBe('tenant-b');
    });
  });
});
