import { describe, it, expect } from 'vitest';
import { openHippoDb, getCurrentSchemaVersion, getSchemaVersion, closeHippoDb } from '../../src/db/index.js';
import { v14 } from '../../src/db/migrations/v14.js';
import { Layer } from '../../src/base/memory/entry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { LATEST_SCHEMA_VERSION } from '../_helpers/schema-version.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry, readEntry } from '../_helpers/root-forms.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { initStore } from '../../src/store/sqlite/fixtures.js';
import { both, forAll, pick } from '../_helpers/property.js';

describe('memory envelope: kind column, delete and update guards, raw_archive, round-trip', () => {
  it('getCurrentSchemaVersion matches the constant in src/db/migrations/current.ts', () => {
    expect(getCurrentSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
  });

  it('fresh db migrates to the latest version', () => {
    const home = makeRoot('a3');
    const db = openHippoDb(home);
    expect(getSchemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    closeHippoDb(db);
    removeDir(home);
  });

  it('memories table has kind column with default distilled', () => {
    const home = makeRoot('a3');
    const db = openHippoDb(home);
    // SAFETY: PRAGMA table_info always returns rows with these column names.
    const cols = db.prepare(`PRAGMA table_info(memories)`).all() as Array<{ name: string; dflt_value: string | null }>;
    const kind = cols.find((c) => c.name === 'kind');
    expect(kind?.dflt_value).toContain('distilled');
    closeHippoDb(db);
    removeDir(home);
  });

  it('rejects kind value outside the allowed set', () => {
    const home = makeRoot('a3');
    const db = openHippoDb(home);
    expect(() =>
      db
        .prepare(
          `INSERT INTO memories (id, created, last_retrieved, retrieval_count, strength, half_life_days, layer, tags_json, emotional_valence, schema_fit, source, conflicts_with_json, pinned, confidence, content, kind) VALUES ('b1','2026-01-01','2026-01-01',0,1.0,7,'episodic','[]','neutral',0.5,'test','[]',0,'observed','c','bogus')`,
        )
        .run(),
    ).toThrow(/invalid kind/i);
    closeHippoDb(db);
    removeDir(home);
  });

  it.each([
    [
      'rejects UPDATE that sets kind to a value outside the allowed set',
      `INSERT INTO memories (id, created, last_retrieved, retrieval_count, strength, half_life_days, layer, tags_json, emotional_valence, schema_fit, source, conflicts_with_json, pinned, confidence, content, kind) VALUES ('u1','2026-01-01','2026-01-01',0,1.0,7,'episodic','[]','neutral',0.5,'test','[]',0,'observed','c','distilled')`,
      `UPDATE memories SET kind='bogus' WHERE id='u1'`,
    ],
    [
      'v15: rejects UPDATE that sets kind=NULL',
      `INSERT INTO memories (id, created, last_retrieved, retrieval_count, strength, half_life_days, layer, tags_json, emotional_valence, schema_fit, source, conflicts_with_json, pinned, confidence, content, kind) VALUES ('upd1','2026-01-01','2026-01-01',0,1.0,7,'episodic','[]','neutral',0.5,'test','[]',0,'observed','c','distilled')`,
      `UPDATE memories SET kind=NULL WHERE id='upd1'`,
    ],
  ] as const)('%s', (_title, insertSql, updateSql) => {
    const home = makeRoot('a3');
    const db = openHippoDb(home);
    try {
      db.prepare(insertSql).run();
      expect(() => db.prepare(updateSql).run()).toThrow(/invalid kind/i);
    } finally {
      closeHippoDb(db);
      removeDir(home);
    }
  });

  it('CRITICAL REGRESSION: DELETE on kind=raw aborts via trigger', () => {
    const home = makeRoot('a3');
    const db = openHippoDb(home);
    db.prepare(
      `INSERT INTO memories (id, created, last_retrieved, retrieval_count, strength, half_life_days, layer, tags_json, emotional_valence, schema_fit, source, conflicts_with_json, pinned, confidence, content, kind) VALUES ('r1','2026-01-01','2026-01-01',0,1.0,7,'episodic','[]','neutral',0.5,'test','[]',0,'observed','c','raw')`,
    ).run();
    expect(() => db.prepare(`DELETE FROM memories WHERE id='r1'`).run()).toThrow(/raw is append-only/);
    const row = db.prepare(`SELECT id FROM memories WHERE id='r1'`).get();
    expect(row).toEqual({ id: 'r1' });
    closeHippoDb(db);
    removeDir(home);
  });

  it('DELETE on kind=distilled proceeds normally', () => {
    const home = makeRoot('a3');
    const db = openHippoDb(home);
    db.prepare(
      `INSERT INTO memories (id, created, last_retrieved, retrieval_count, strength, half_life_days, layer, tags_json, emotional_valence, schema_fit, source, conflicts_with_json, pinned, confidence, content, kind) VALUES ('d1','2026-01-01','2026-01-01',0,1.0,7,'episodic','[]','neutral',0.5,'test','[]',0,'observed','c','distilled')`,
    ).run();
    db.prepare(`DELETE FROM memories WHERE id='d1'`).run();
    const row = db.prepare(`SELECT id FROM memories WHERE id='d1'`).get();
    expect(row).toBeUndefined();
    closeHippoDb(db);
    removeDir(home);
  });

  it.each(['scope', 'owner', 'artifact_ref'])('memories table has nullable %s column', (col) => {
    const home = makeRoot('a3');
    const db = openHippoDb(home);
    // SAFETY: PRAGMA table_info always returns rows with these column names.
    const cols = db.prepare(`PRAGMA table_info(memories)`).all() as Array<{ name: string; notnull: number }>;
    const c = cols.find((x) => x.name === col);
    expect(c?.notnull).toBe(0);
    closeHippoDb(db);
    removeDir(home);
  });

  it('backfills kind=superseded for rows with superseded_by set, kind=distilled otherwise', () => {
    const home = makeRoot('a3');
    const db = openHippoDb(home);
    // The v14→v15 NULL guard means we cannot null out kind in app code to simulate
    // pre-A3 state (the trigger aborts). Instead, drop the triggers, simulate, re-run
    // the migration, which is safe to run twice, then verify.
    db.exec(`DROP TRIGGER IF EXISTS trg_memories_kind_check_insert`);
    db.exec(`DROP TRIGGER IF EXISTS trg_memories_kind_check_update`);
    db.prepare(
      `INSERT INTO memories (id, created, last_retrieved, retrieval_count, strength, half_life_days, layer, tags_json, emotional_valence, schema_fit, source, conflicts_with_json, pinned, confidence, content, superseded_by, kind) VALUES ('s1','2026-01-01','2026-01-01',0,1.0,7,'episodic','[]','neutral',0.5,'test','[]',0,'observed','old','s2',NULL)`,
    ).run();
    db.prepare(
      `INSERT INTO memories (id, created, last_retrieved, retrieval_count, strength, half_life_days, layer, tags_json, emotional_valence, schema_fit, source, conflicts_with_json, pinned, confidence, content, kind) VALUES ('s2','2026-01-01','2026-01-01',0,1.0,7,'episodic','[]','neutral',0.5,'test','[]',0,'observed','new',NULL)`,
    ).run();
    v14.up(db);
    // SAFETY: literal SELECT of the kind column for rows this test just
    // inserted; the migration's backfill above guarantees kind is set.
    const s1 = db.prepare(`SELECT kind FROM memories WHERE id='s1'`).get() as { kind: string };
    // SAFETY: see above.
    const s2 = db.prepare(`SELECT kind FROM memories WHERE id='s2'`).get() as { kind: string };
    expect(s1.kind).toBe('superseded');
    expect(s2.kind).toBe('distilled');
    closeHippoDb(db);
    removeDir(home);
  });

  it('raw_archive table exists with required columns', () => {
    const home = makeRoot('a3');
    const db = openHippoDb(home);
    // SAFETY: PRAGMA table_info always returns rows with a name column.
    const cols = db.prepare(`PRAGMA table_info(raw_archive)`).all() as Array<{ name: string }>;
    const names = cols.map((c) => c.name);
    expect(names).toEqual(
      expect.arrayContaining(['id', 'memory_id', 'archived_at', 'reason', 'archived_by', 'payload_json']),
    );
    closeHippoDb(db);
    removeDir(home);
  });

  it('createMemory accepts envelope fields and round-trips through SQLite', () => {
    const home = makeRoot('mem');
    const e = createMemory('slack message ingested', {
      layer: Layer.Episodic,
      kind: 'raw',
      scope: 'team:eng',
      owner: 'user:42',
      artifactRef: 'slack://team/channel/1700000000.123',
    });
    expect(e.kind).toBe('raw');
    expect(e.scope).toBe('team:eng');
    expect(e.owner).toBe('user:42');
    expect(e.artifactRef).toBe('slack://team/channel/1700000000.123');

    writeEntry(home, e);
    const read = readEntry(home, e.id);
    expect(read).not.toBeNull();
    expect(read!.kind).toBe('raw');
    expect(read!.scope).toBe('team:eng');
    expect(read!.owner).toBe('user:42');
    expect(read!.artifactRef).toBe('slack://team/channel/1700000000.123');
    removeDir(home);
  });

  it('createMemory defaults envelope fields when not provided', () => {
    const home = makeRoot('mem');
    const e = createMemory('some distilled fact', { layer: Layer.Episodic });
    expect(e.kind).toBe('distilled');
    expect(e.scope).toBeNull();
    expect(e.owner).toBeNull();
    expect(e.artifactRef).toBeNull();

    writeEntry(home, e);
    const read = readEntry(home, e.id);
    expect(read!.kind).toBe('distilled');
    expect(read!.scope).toBeNull();
    expect(read!.owner).toBeNull();
    expect(read!.artifactRef).toBeNull();
    removeDir(home);
  });

  // v15 hardening: NULL-kind bypass closure + raw_archive uniqueness
  it('v15: rejects INSERT with kind=NULL (closes the v14 NULL bypass)', () => {
    const home = makeRoot('a3');
    const db = openHippoDb(home);
    try {
      expect(() =>
        db
          .prepare(
            `INSERT INTO memories (id, created, last_retrieved, retrieval_count, strength, half_life_days, layer, tags_json, emotional_valence, schema_fit, source, conflicts_with_json, pinned, confidence, content, kind) VALUES ('null1','2026-01-01','2026-01-01',0,1.0,7,'episodic','[]','neutral',0.5,'test','[]',0,'observed','c',NULL)`,
          )
          .run(),
      ).toThrow(/invalid kind/i);
    } finally {
      closeHippoDb(db);
      removeDir(home);
    }
  });

  it('v15: raw_archive (memory_id, archived_at) is unique', () => {
    const home = makeRoot('a3');
    const db = openHippoDb(home);
    const ts = '2026-04-29T12:00:00.000Z';
    db.prepare(
      `INSERT INTO raw_archive (memory_id, archived_at, reason, archived_by, payload_json) VALUES (?, ?, ?, ?, ?)`,
    ).run('m1', ts, 'test', 'user:1', '{}');
    expect(() =>
      db
        .prepare(
          `INSERT INTO raw_archive (memory_id, archived_at, reason, archived_by, payload_json) VALUES (?, ?, ?, ?, ?)`,
        )
        .run('m1', ts, 'duplicate at same instant', 'user:1', '{}'),
    ).toThrow(/UNIQUE constraint/i);
    // Different timestamps for the same memory_id are allowed (history)
    db.prepare(
      `INSERT INTO raw_archive (memory_id, archived_at, reason, archived_by, payload_json) VALUES (?, ?, ?, ?, ?)`,
    ).run('m1', '2026-04-29T13:00:00.000Z', 'second event', 'user:1', '{}');
    closeHippoDb(db);
    removeDir(home);
  });

  it('triggers reject NULL and invalid kinds on INSERT and UPDATE without mutating state', async () => {
    const ops: readonly ('insert' | 'update')[] = ['insert', 'update'];
    const baseKinds: readonly ('raw' | 'distilled' | 'superseded' | 'archived')[] = [
      'raw',
      'distilled',
      'superseded',
      'archived',
    ];
    const badKinds: readonly (string | null)[] = [
      null,
      null,
      null,
      'bogus',
      '',
      'RAW',
      'deleted',
      ' raw',
      'raw ',
      '\traw',
      'distilled\n',
      ' superseded ',
      '\r\narchived',
    ];
    const gen = both(pick(ops), both(pick(badKinds), pick(baseKinds)));
    const insertSql = `INSERT INTO memories (id, created, last_retrieved, retrieval_count, strength, half_life_days, layer, tags_json, emotional_valence, schema_fit, source, conflicts_with_json, pinned, confidence, content, kind) VALUES (?, '2026-01-01', '2026-01-01', 0, 1.0, 7, 'episodic', '[]', 'neutral', 0.5, 'test', '[]', 0, 'observed', 'kind guard probe', ?)`;

    const home = makeRoot('a3-prop', { init: false });
    initStore(home);
    const db = openHippoDb(home);
    try {
      await forAll(126, 24, gen, ([op, [badKind, baseKind]]) => {
        let outcome = 'invalid kind, no change';
        db.exec('BEGIN');
        try {
          if (op === 'update') db.prepare(insertSql).run('kg-seed', baseKind);
          const rowsNow = () => JSON.stringify(db.prepare('SELECT id, kind FROM memories ORDER BY id').all());
          const before = rowsNow();
          let thrown = 'no error';
          try {
            if (op === 'update') db.prepare('UPDATE memories SET kind = ? WHERE id = ?').run(badKind, 'kg-seed');
            else db.prepare(insertSql).run('kg-new', badKind);
          } catch (error) {
            thrown = error instanceof Error ? error.message : String(error);
          }
          if (!/invalid kind/i.test(thrown) || rowsNow() !== before) {
            outcome = 'accepted or wrong error';
          }
        } finally {
          db.exec('ROLLBACK');
        }
        expect(outcome).toBe('invalid kind, no change');
      });
    } finally {
      closeHippoDb(db);
      removeDir(home);
    }
  });
});
