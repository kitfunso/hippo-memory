// A store already at CURRENT_SCHEMA_VERSION must open write-free: same-value
// meta upserts on every open turned a concurrent writer into a locked read.
import { describe, it, expect, beforeEach } from 'vitest';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createMemory } from '../../src/entry/memory.js';
import { Layer } from '../../src/base/memory/entry.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { openHippoDb, closeHippoDb, getMeta } from '../../src/db/index.js';
import { countMatching, recordStatements, STORE_OPEN } from '../_helpers/count-statements.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { initStore } from '../_helpers/env-global-opens.js';
import { both, forAll, int, pick } from '../_helpers/property.js';

const require = createRequire(import.meta.url);
// SAFETY: node:sqlite has no bundled types; this require + cast mirrors
// tests/store/store-migration.test.ts's documented boundary.
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (path: string) => {
    exec(sql: string): void;
    close(): void;
  };
};

// Statements that need the write lock; a caught one waits out the lock holder, which only a clock would show.
const NEEDS_WRITE_LOCK =
  /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|BEGIN|SAVEPOINT|VACUUM)\b|PRAGMA (user_version|schema_version) =/;

let root: string;

beforeEach(() => {
  root = makeRoot('open-write-free', { init: false });
});

describe('openHippoDb on an already-current store is write-free', () => {
  it('runs no statement that needs the write lock, even while a second connection holds BEGIN IMMEDIATE', () => {
    // Fully migrate + stamp fts5_available first.
    closeHippoDb(openHippoDb(root));

    const dbPath = join(root, 'hippo.db');
    const holder = new DatabaseSync(dbPath);
    holder.exec('PRAGMA busy_timeout = 0');
    holder.exec('BEGIN IMMEDIATE');
    holder.exec(
      `INSERT INTO meta(key, value) VALUES('lockprobe', 'x') ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    );

    try {
      const { result: db, statements } = recordStatements(() => openHippoDb(root));
      closeHippoDb(db);
      // The recorder saw exactly the one connection this open makes, so the empty list below is not a dead spy.
      expect(countMatching(statements, STORE_OPEN)).toBe(1);
      expect(statements.filter((sql) => NEEDS_WRITE_LOCK.test(sql))).toEqual([]);
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
    }
  });

  it('opens any current store, whatever rows it holds, with no write and with its busy wait set before journal_mode', async () => {
    initStore(root);
    closeHippoDb(openHippoDb(root));
    const layers = [Layer.Buffer, Layer.Episodic, Layer.Semantic];
    let written = 0;
    await forAll(105, 8, both(int(0, 3), both(pick(layers), int(1, 3))), ([rows, [layer, opens]]) => {
      for (let i = 0; i < rows; i++) {
        writeEntry(
          root,
          createMemory(`write-free open row ${written++}`, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, layer }),
        );
      }
      const outcomes = new Set<string>();
      for (let i = 0; i < opens; i++) {
        const { result: db, statements } = recordStatements(() => openHippoDb(root));
        closeHippoDb(db);
        const busy = statements.findIndex((sql) => STORE_OPEN.test(sql));
        const journal = statements.findIndex((sql) => sql.startsWith('PRAGMA journal_mode'));
        if (statements.some((sql) => NEEDS_WRITE_LOCK.test(sql))) outcomes.add('wrote on open');
        else if (busy < 0 || (journal >= 0 && journal < busy)) outcomes.add('journal_mode before the busy wait');
        else outcomes.add('write-free, busy wait first');
      }
      expect([...outcomes].join()).toBe('write-free, busy wait first');
    });
  });

  it('self-heal is intact: fresh store stamps fts5_available=1', () => {
    const db = openHippoDb(root);
    try {
      expect(getMeta(db, 'fts5_available')).toBe('1');
    } finally {
      closeHippoDb(db);
    }
  });

  it('self-heal is intact: dropping memories_fts rebuilds and backfills it on reopen', () => {
    initStore(root);
    const m = createMemory('fts self-heal probe content', {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      layer: Layer.Episodic,
    });
    writeEntry(root, m);

    const db1 = openHippoDb(root);
    try {
      db1.exec('DROP TABLE memories_fts');
    } finally {
      closeHippoDb(db1);
    }

    const db2 = openHippoDb(root);
    try {
      // SAFETY: the query selects only `name`, a TEXT column of sqlite_master.
      const tables = db2
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='memories_fts'`)
        .all() as Array<{ name: string }>;
      expect(tables.length).toBe(1);
      // SAFETY: an aggregate SELECT returns exactly one row and COUNT(*) is an integer.
      const row = db2.prepare(`SELECT COUNT(*) AS c FROM memories_fts WHERE id = ?`).get(m.id) as
        | { c?: number }
        | undefined;
      expect(row?.c ?? 0).toBe(1);
      expect(getMeta(db2, 'fts5_available')).toBe('1');
    } finally {
      closeHippoDb(db2);
    }
  });
});
