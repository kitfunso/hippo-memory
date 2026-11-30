import { describe, expect, it } from 'vitest';
import { PROTECTED_ROWS } from '../../src/base/memory/memory-audit.js';
import { Layer } from '../../src/base/memory/entry.js';
import { closeHippoDb, openHippoDbReadOnly, type DatabaseSyncLike } from '../../src/db/index.js';
import { storeFilesOf } from '../../src/store/sqlite/runtime/handles.js';
import { CONNECTION_SITES, connectionSites, constraintSwitches, statementsIn } from '../_helpers/connection-census.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { openStoreAt } from '../_helpers/make-root.js';
import { repairQualityOnce, writeEntry } from '../_helpers/root-forms.js';
import { attempt, storesOfEveryKind } from '../_helpers/schema-stores.js';

const stores = storesOfEveryKind('connection-invariants');

function foreignKeysOn(db: DatabaseSyncLike): number {
  // SAFETY: PRAGMA foreign_keys answers one row with one INTEGER column.
  return (db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys;
}

function orphanCount(db: DatabaseSyncLike): number {
  return db.prepare('PRAGMA foreign_key_check').all().length;
}

describe('every connection that writes rows to hippo.db has foreign keys on before its first kept write', () => {
  it('finds each SQLite connection site in src, and no pragma that turns a constraint off', () => {
    expect(connectionSites()).toEqual(CONNECTION_SITES);
    expect(constraintSwitches()).toEqual([]);
  });

  it('runs only pragmas and BEGIN on the checkpoint and lock connections', () => {
    for (const file of ['src/db/wal-checkpointer.ts', 'src/host/file-lock.ts']) {
      expect(statementsIn(file).length).toBeGreaterThan(0);
      expect(statementsIn(file).filter((sql) => !/^(PRAGMA|BEGIN)\b/i.test(sql))).toEqual([]);
    }
  });

  it('opens each read-write connection with foreign keys on, through openHippoDb and through a grant', () => {
    for (const { root, db } of stores()) {
      expect(foreignKeysOn(db)).toBe(1);
      const granted = openStoreAt(root);
      try {
        expect(foreignKeysOn(granted)).toBe(1);
      } finally {
        closeHippoDb(granted);
      }
    }
  });

  it('refuses every write on a read-only open', () => {
    for (const { root } of stores()) {
      const db = openHippoDbReadOnly(root);
      try {
        expect(attempt(db, "INSERT INTO meta(key, value) VALUES ('probe', '1')")).toMatch(/readonly/);
      } finally {
        closeHippoDb(db);
      }
    }
  });

  it('opens quality repair unmigrated with foreign keys on, so its delete of a memory leaves no orphan', async () => {
    for (const { root, db } of stores()) {
      const grant = storeFilesOf(root).opens.grant;
      expect(grant.withUnmigrated(root, false, foreignKeysOn)).toBe(1);
      const entry = createMemory('Found local migration files to be', {
        source: 'capture',
        confidence: 'observed',
        layer: Layer.Episodic,
      });
      writeEntry(root, entry);
      db.prepare(
        `INSERT INTO memory_physics (memory_id, position_blob, velocity_blob, mass, charge, temperature, last_simulation)
         VALUES (?, x'00', x'00', 1, 0, 1, '2026-01-01T00:00:00.000Z')`,
      ).run(entry.id);
      const result = await repairQualityOnce(storeFilesOf(root), 'default', PROTECTED_ROWS);
      expect(result?.appliedIds).toEqual([entry.id]);
      expect(db.prepare('SELECT memory_id FROM memory_physics WHERE memory_id = ?').all(entry.id)).toEqual([]);
      expect(orphanCount(db)).toBe(0);
    }
  });
});
