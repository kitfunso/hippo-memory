import { describe, it, expect } from 'vitest';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { v14 } from '../../src/db/migrations/v14.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { initStore } from '../../src/store/sqlite/fixtures.js';
import { both, forAll, pick } from '../_helpers/property.js';

describe('memory envelope: kind column, delete and update guards, raw_archive, round-trip', () => {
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
