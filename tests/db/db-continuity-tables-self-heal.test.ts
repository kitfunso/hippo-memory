// Continuity-tables self-heal (2026-08-15 incident): a store stamped past a
// table's migration but missing it crashed every prompt; ensureContinuityTables fixes it.
import { describe, it, expect, beforeEach } from 'vitest';
import { openHippoDb, closeHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { HEALED_TABLES } from '../../src/db/continuity-tables.js';
import { LATEST_SCHEMA_VERSION_STR } from '../_helpers/schema-version.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { runCliOut } from '../_helpers/run-cli-as.js';
import { saveActiveTaskSnapshot } from '../_helpers/root-forms.js';
import { arr, forAll, pick } from '../_helpers/property.js';

function tableNames(db: DatabaseSyncLike): string[] {
  // SAFETY: row shape guaranteed by the `SELECT name FROM sqlite_master` projection.
  return (
    db.prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`).all() as Array<{ name: string }>
  ).map((r) => r.name);
}

function getMeta(db: DatabaseSyncLike, key: string): string | undefined {
  // SAFETY: row shape guaranteed by the `SELECT value FROM meta` projection.
  const row = db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as { value?: string } | undefined;
  return row?.value;
}

interface ColumnInfo {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

function columns(db: DatabaseSyncLike, table: string): ColumnInfo[] {
  // SAFETY: PRAGMA table_info always yields rows shaped like ColumnInfo.
  return db.prepare(`PRAGMA table_info(${table})`).all() as ColumnInfo[];
}

function indexNames(db: DatabaseSyncLike, table: string): string[] {
  // SAFETY: PRAGMA index_list always yields rows with a `name` column.
  return (db.prepare(`PRAGMA index_list(${table})`).all() as Array<{ name: string }>).map((r) => r.name).sort();
}

function continuitySchema(db: DatabaseSyncLike): string {
  return JSON.stringify(
    HEALED_TABLES.map((table) => [
      table,
      columns(db, table),
      indexNames(db, table),
      db
        .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? ORDER BY name`)
        .all(table),
    ]),
  );
}

describe('continuity tables self-heal, missing table after schema stamp', () => {
  let root: string;

  beforeEach(() => {
    root = makeRoot('continuity-heal');
  });

  it('restores any set of lost continuity tables to the shape a fresh store has', async () => {
    const fresh = openHippoDb(makeRoot('continuity-fresh'));
    let want: string;
    try {
      want = continuitySchema(fresh);
    } finally {
      closeHippoDb(fresh);
    }
    await forAll(106, 10, arr(pick(HEALED_TABLES), 1, 4), (lost) => {
      const db1 = openHippoDb(root);
      try {
        for (const table of new Set(lost)) db1.exec(`DROP TABLE IF EXISTS ${table}`);
      } finally {
        closeHippoDb(db1);
      }
      const db2 = openHippoDb(root);
      let got: string;
      try {
        got = continuitySchema(db2);
      } finally {
        closeHippoDb(db2);
      }
      expect(got === want ? 'healed to the fresh shape' : 'a lost table stayed lost or misshapen').toBe(
        'healed to the fresh shape',
      );
    });
  });

  it('migrates a genuine pre-v16 task_snapshots shape and still ends at full parity', () => {
    // codex round 2: an index on tenant_id or scope created before v16/v23 add them throws.
    const db = openHippoDb(root);
    try {
      db.exec('DROP TABLE task_snapshots');
      db.exec(`
        CREATE TABLE task_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task TEXT NOT NULL,
          summary TEXT NOT NULL,
          next_step TEXT NOT NULL,
          status TEXT NOT NULL,
          source TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          session_id TEXT
        )
      `);
      db.prepare(`UPDATE meta SET value = ? WHERE key = 'schema_version'`).run('15');
    } finally {
      closeHippoDb(db);
    }

    const migrated = openHippoDb(root);
    const fresh = makeRoot('continuity-fresh');
    try {
      const a = openHippoDb(fresh);
      try {
        expect(getMeta(migrated, 'schema_version')).toBe(LATEST_SCHEMA_VERSION_STR);
        expect(columns(migrated, 'task_snapshots')).toEqual(columns(a, 'task_snapshots'));
        expect(indexNames(migrated, 'task_snapshots')).toEqual(indexNames(a, 'task_snapshots'));
      } finally {
        closeHippoDb(a);
      }
    } finally {
      closeHippoDb(migrated);
    }
  });

  it('hippo context runs on the incident shape (real CLI verb, real store)', async () => {
    // CLI resolves hippoRoot as <cwd>/.hippo, unlike the direct-hippoRoot
    // calls above, so this case needs its own project/.hippo pair.
    const { base: projectDir, root: hippoDir } = makeStore('continuity-heal-cli');
    saveActiveTaskSnapshot(hippoDir, 'default', {
      task: 'Resume the current branch cleanly',
      summary: 'Continuity self-heal regression coverage.',
      nextStep: 'Verify context does not crash on missing tables.',
      sessionId: 'sess-heal',
      source: 'test',
    });

    const db = openHippoDb(hippoDir);
    try {
      db.exec('DROP TABLE session_handoffs');
      db.exec('DROP TABLE session_events');
    } finally {
      closeHippoDb(db);
    }

    const env = { ...process.env, HIPPO_SESSION_ID: 'sess-heal' };

    const runContext = (...args: string[]): Promise<string> =>
      runCliOut(['context', ...args, '--budget', '1500'], { cwd: projectDir, env });
    const pinned = await runContext('--pinned-only');
    const auto = await runContext('--auto');

    const healed = openHippoDb(hippoDir);
    try {
      expect(tableNames(healed)).toEqual(expect.arrayContaining(['session_handoffs', 'session_events']));
    } finally {
      closeHippoDb(healed);
    }
    // The saved task is the one row the context block can only print if the store was readable.
    expect(pinned + auto).toContain('Resume the current branch cleanly');
  });
});
