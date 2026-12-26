// backfillFtsIndex counted the FTS5 virtual table itself on every open,
// walking every document. Real SQLite store, no mocks.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { storeFilesOf } from '../_helpers/env-global-opens.js';
import { deleteEntriesInBatches } from '../../src/store/sqlite/entries/delete-and-batch.js';
import { loadSearchEntries, writeEntriesTogether, writeEntry } from '../_helpers/root-forms.js';
import { createMemory } from '../../src/entry/memory.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { openHippoDb, closeHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { repairFtsDrift } from '../../src/db/migrate.js';
import { recordStatements } from '../_helpers/count-statements.js';
import { makeRoot } from '../_helpers/make-root.js';

const require = createRequire(import.meta.url);
// SAFETY: node:sqlite has no bundled types; mirrors tests/db/db-open-write-free.test.ts.
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: { prototype: { prepare: (sql: string) => object } };
};

const FTS_COUNT = /COUNT\(\*\)[\s\S]*FROM memories_fts(?!_)/i;

interface PlanStep {
  id: number;
  parent: number;
  detail: string;
}

/** Plan steps that scan the full-text table once per row of an outer loop: a correlated subquery, or the inner side of a join. */
function indexScansPerRow(db: DatabaseSyncLike, sql: string): string[] {
  // SAFETY: EXPLAIN QUERY PLAN answers one row per step: its id, its parent's id and its text.
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as PlanStep[];
  const correlated = (step: PlanStep | undefined): boolean =>
    step !== undefined && (step.detail.startsWith('CORRELATED') || correlated(plan.find((p) => p.id === step.parent)));
  const innerLoop = (step: PlanStep): boolean =>
    plan.some((other) => other.parent === step.parent && other.id < step.id && /^(SCAN|SEARCH) /.test(other.detail));
  return plan
    .filter((step) => step.detail.includes('VIRTUAL TABLE') && (correlated(step) || innerLoop(step)))
    .map((step) => step.detail);
}

let root: string;

beforeEach(() => {
  root = makeRoot('f2-fts-count');
  writeEntry(
    root,
    createMemory('a distinctive gribblesnort memory row for the fts count test', {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
    }),
  );
});

describe('FTS sync check does not count the virtual table itself', () => {
  it('opening an initialised store issues no COUNT(*) against memories_fts', () => {
    const statements: string[] = [];
    const originalPrepare = DatabaseSync.prototype.prepare;
    const spy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (
      this: DatabaseSyncLike,
      ...args: [string]
    ) {
      statements.push(args[0]);
      return originalPrepare.apply(this, args);
    });
    try {
      const db = openHippoDb(root);
      closeHippoDb(db);
    } finally {
      spy.mockRestore();
    }

    expect(statements.some((sql) => FTS_COUNT.test(sql))).toBe(false);
  });

  it('still heals a store whose fts row drifted out from under it', () => {
    const db = openHippoDb(root);
    db.prepare(`DELETE FROM memories_fts WHERE content LIKE '%gribblesnort%'`).run();
    closeHippoDb(db);

    const found = loadSearchEntries(root, 'gribblesnort', 10);

    expect(found.some((e) => e.content.includes('gribblesnort'))).toBe(true);
  });
});

describe('a batch of writes or deletes', () => {
  it('scans the index once for the batch, and leaves it with one row per live memory', () => {
    const rows = ['alpha', 'bravo', 'delta'].map((word) => createMemory(`the ${word} service listens on a port`));
    const indexDeletes = (sql: string): boolean => /^\s*DELETE FROM memories_fts/.test(sql);
    const indexed = (): string[] => {
      const db = openHippoDb(root);
      try {
        // SAFETY: the SELECT returns each index row's id.
        return (db.prepare('SELECT id FROM memories_fts').all() as { id: string }[]).map((r) => r.id);
      } finally {
        closeHippoDb(db);
      }
    };
    const seed = indexed();

    writeEntriesTogether(root, rows);
    const again = recordStatements(() => writeEntriesTogether(root, rows));
    expect(again.statements.filter(indexDeletes)).toHaveLength(1);
    expect(indexed().sort()).toEqual([...seed, ...rows.map((r) => r.id)].sort());

    const targets = rows.map(({ id }) => ({ id, reason: 'test' }));
    const db = openHippoDb(root);
    const gone = recordStatements(() => deleteEntriesInBatches(db, storeFilesOf(root), targets, {}));
    closeHippoDb(db);
    expect(gone.result).toEqual([true, true, true]);
    expect(gone.statements.filter(indexDeletes)).toHaveLength(1);
    expect(indexed()).toEqual(seed);
  });
});

describe('FTS drift repair', () => {
  // `id` is UNINDEXED in memories_fts, so a per-row lookup scans the whole index and the repair grows with the square of the store.
  it('heals one missing row in a 10,000-row store with no scan of the index per memory', () => {
    const db = openHippoDb(root);
    try {
      // SAFETY: pragma_table_info yields one row per column with its name.
      const columns = (
        db.prepare(`SELECT name FROM pragma_table_info('memories') WHERE name != 'id'`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      db.exec(`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 9999)
        INSERT INTO memories(id, ${columns.join(', ')}) SELECT 'mem_bulk_' || n.i, ${columns.join(', ')} FROM memories, n;
        DELETE FROM memories_fts;
        INSERT INTO memories_fts(id, content, tags) SELECT id, content, tags_json FROM memories;
      `);
      db.exec(`DELETE FROM memories_fts WHERE id = 'mem_bulk_5000'`);

      const { result: healed, statements } = recordStatements(() => repairFtsDrift(db));

      expect(healed).toBe(true);
      // SAFETY: the SELECT returns one COUNT(*) AS c row.
      const missing = db
        .prepare(`SELECT COUNT(*) AS c FROM memories WHERE id NOT IN (SELECT id FROM memories_fts)`)
        .get() as { c: number };
      expect(Number(missing.c)).toBe(0);
      // The work sits inside each statement, where no statement or row count sees it; the plan names the loop.
      // The insert of missing rows and the orphan delete; the drift count reads the docsize shadow table instead.
      expect(statements.filter((sql) => /memories_fts(?!_)/.test(sql))).toHaveLength(2);
      expect(statements.flatMap((sql) => indexScansPerRow(db, sql))).toEqual([]);
    } finally {
      closeHippoDb(db);
    }
  });
});
