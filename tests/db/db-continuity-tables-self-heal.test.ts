// Continuity-tables self-heal (2026-08-15 incident): a store stamped past a
// table's migration but missing it crashed every prompt; ensureContinuityTables fixes it.
import { describe, it, expect, beforeEach } from 'vitest';
import { openHippoDb, closeHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { HEALED_TABLES, HEALED_TRIGGERS } from '../../src/db/continuity-tables.js';
import { LATEST_SCHEMA_VERSION_STR } from '../_helpers/schema-version.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { runCliOut } from '../_helpers/run-cli-as.js';
import { saveActiveTaskSnapshot, appendSessionEvent, saveSessionHandoff } from '../_helpers/root-forms.js';
import { arr, forAll, pick } from '../_helpers/property.js';

const CONTINUITY_TABLES = [
  'task_snapshots',
  'session_events',
  'session_handoffs',
  'cards',
  'card_deps',
  'card_runs',
  'card_comments',
  'memory_quarantine',
] as const;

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

function snapshotTriggers(db: DatabaseSyncLike): Array<{ name: string; sql: string }> {
  // SAFETY: the SELECT names two TEXT columns, name and sql.
  return db
    .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'task_snapshots' ORDER BY name`)
    .all() as Array<{ name: string; sql: string }>;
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

function insertSnapshot(db: DatabaseSyncLike, status: string): void {
  db.prepare(
    `INSERT INTO task_snapshots (task, summary, next_step, status, source, created_at, updated_at) ` +
      `VALUES ('task', 'summary', 'next', ?, 'test', '2026-01-01', '2026-01-01')`,
  ).run(status);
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

  it('heals a v41 store missing session_handoffs', () => {
    const db1 = openHippoDb(root);
    try {
      db1.exec('DROP TABLE session_handoffs');
      expect(getMeta(db1, 'schema_version')).toBe(LATEST_SCHEMA_VERSION_STR);
    } finally {
      closeHippoDb(db1);
    }

    const db2 = openHippoDb(root);
    try {
      expect(tableNames(db2)).toContain('session_handoffs');
      expect(getMeta(db2, 'schema_version')).toBe(LATEST_SCHEMA_VERSION_STR);
    } finally {
      closeHippoDb(db2);
    }
  });

  it('heals all continuity tables dropped in one open', () => {
    const db1 = openHippoDb(root);
    try {
      for (const table of CONTINUITY_TABLES) {
        db1.exec(`DROP TABLE ${table}`);
      }
    } finally {
      closeHippoDb(db1);
    }

    const db2 = openHippoDb(root);
    try {
      const tables = tableNames(db2);
      for (const table of CONTINUITY_TABLES) {
        expect(tables).toContain(table);
      }
    } finally {
      closeHippoDb(db2);
    }
  });

  it('column parity: a healed table matches a fresh store exactly', () => {
    const freshDb = openHippoDb(root);
    const freshColumns: Record<string, ColumnInfo[]> = {};
    try {
      for (const table of CONTINUITY_TABLES) {
        freshColumns[table] = columns(freshDb, table);
      }
    } finally {
      closeHippoDb(freshDb);
    }

    for (const table of CONTINUITY_TABLES) {
      const healRoot = makeRoot('continuity-heal-col');
      const db1 = openHippoDb(healRoot);
      try {
        db1.exec(`DROP TABLE ${table}`);
      } finally {
        closeHippoDb(db1);
      }
      const db2 = openHippoDb(healRoot);
      try {
        expect(columns(db2, table)).toEqual(freshColumns[table]);
      } finally {
        closeHippoDb(db2);
      }
    }
  });

  it('index parity: a healed table matches a fresh store exactly', () => {
    const freshDb = openHippoDb(root);
    const freshIndexes: Record<string, string[]> = {};
    try {
      for (const table of CONTINUITY_TABLES) {
        freshIndexes[table] = indexNames(freshDb, table);
      }
    } finally {
      closeHippoDb(freshDb);
    }

    for (const table of CONTINUITY_TABLES) {
      const healRoot = makeRoot('continuity-heal-idx');
      const db1 = openHippoDb(healRoot);
      try {
        db1.exec(`DROP TABLE ${table}`);
      } finally {
        closeHippoDb(db1);
      }
      const db2 = openHippoDb(healRoot);
      try {
        expect(indexNames(db2, table)).toEqual(freshIndexes[table]);
      } finally {
        closeHippoDb(db2);
      }
    }
  });

  it('heals both status triggers with a dropped task_snapshots, and the healed table refuses a bad status', () => {
    const db1 = openHippoDb(root);
    try {
      db1.exec('DROP TABLE task_snapshots');
    } finally {
      closeHippoDb(db1);
    }

    const db2 = openHippoDb(root);
    try {
      expect(snapshotTriggers(db2).map((t) => t.name)).toEqual([...HEALED_TRIGGERS].sort());
      expect(() => insertSnapshot(db2, 'session_end')).toThrow(/invalid task snapshot status/);
      insertSnapshot(db2, 'session-ended');
    } finally {
      closeHippoDb(db2);
    }
  });

  it.each(HEALED_TRIGGERS)('heals %s when only that trigger is dropped', (trigger) => {
    const db1 = openHippoDb(root);
    try {
      insertSnapshot(db1, 'active');
      db1.exec(`DROP TRIGGER ${trigger}`);
    } finally {
      closeHippoDb(db1);
    }

    const db2 = openHippoDb(root);
    try {
      expect(snapshotTriggers(db2).map((t) => t.name)).toEqual([...HEALED_TRIGGERS].sort());
      expect(() => db2.exec(`UPDATE task_snapshots SET status = 'session_end'`)).toThrow(
        /invalid task snapshot status/,
      );
      expect(() => insertSnapshot(db2, 'session_end')).toThrow(/invalid task snapshot status/);
    } finally {
      closeHippoDb(db2);
    }
  });

  it('trigger parity: a healed table carries the same trigger SQL as a fresh store', () => {
    const freshDb = openHippoDb(root);
    let fresh: Array<{ name: string; sql: string }>;
    try {
      fresh = snapshotTriggers(freshDb);
    } finally {
      closeHippoDb(freshDb);
    }

    const healRoot = makeRoot('continuity-heal-trg');
    const db1 = openHippoDb(healRoot);
    try {
      db1.exec('DROP TABLE task_snapshots');
    } finally {
      closeHippoDb(db1);
    }
    const db2 = openHippoDb(healRoot);
    try {
      expect(fresh).toHaveLength(HEALED_TRIGGERS.length);
      expect(snapshotTriggers(db2)).toEqual(fresh);
    } finally {
      closeHippoDb(db2);
    }
  });

  it('is a no-op on a healthy store', async () => {
    saveActiveTaskSnapshot(root, 'default', {
      task: 'Sample task',
      summary: 'Sample summary',
      nextStep: 'Sample next step',
      sessionId: 'sess-healthy',
      source: 'test',
    });
    await appendSessionEvent(root, 'default', {
      sessionId: 'sess-healthy',
      eventType: 'note',
      content: 'Sample event content',
      source: 'test',
    });
    saveSessionHandoff(root, 'default', {
      version: 1,
      sessionId: 'sess-healthy',
      summary: 'Sample handoff',
      nextAction: 'Sample next action',
      artifacts: [],
    });

    const countsBefore: Record<string, number> = {};
    const dbBefore = openHippoDb(root);
    try {
      for (const table of CONTINUITY_TABLES) {
        // SAFETY: COUNT(*) always returns a single row with a `c` column.
        const row = dbBefore.prepare(`SELECT COUNT(*) as c FROM ${table}`).get() as { c: number };
        countsBefore[table] = row.c;
      }
    } finally {
      closeHippoDb(dbBefore);
    }

    const dbAfter = openHippoDb(root);
    try {
      for (const table of CONTINUITY_TABLES) {
        // SAFETY: COUNT(*) always returns a single row with a `c` column.
        const row = dbAfter.prepare(`SELECT COUNT(*) as c FROM ${table}`).get() as { c: number };
        expect(row.c).toBe(countsBefore[table]);
      }
      expect(getMeta(dbAfter, 'schema_version')).toBe(LATEST_SCHEMA_VERSION_STR);
    } finally {
      closeHippoDb(dbAfter);
    }
  });

  it('heals task_snapshots on a store below v22, before the migrations that reference it', () => {
    // v4, v16 and v22 ALTER or read task_snapshots; a store that lost it below v22 died there.
    const db = openHippoDb(root);
    try {
      db.exec('DROP TABLE task_snapshots');
      db.prepare(`UPDATE meta SET value = ? WHERE key = 'schema_version'`).run('19');
    } finally {
      closeHippoDb(db);
    }

    const healed = openHippoDb(root);
    try {
      expect(tableNames(healed)).toContain('task_snapshots');
      expect(getMeta(healed, 'schema_version')).toBe(LATEST_SCHEMA_VERSION_STR);
    } finally {
      closeHippoDb(healed);
    }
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
