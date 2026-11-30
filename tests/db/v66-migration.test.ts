import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { closeHippoDb, getMeta, getSchemaVersion, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { v66 } from '../../src/db/migrations/v66.js';
import { tableColumns, tableExists, tableHasColumn } from '../../src/db/tables.js';
import { makeRoot } from '../_helpers/make-root.js';
import { activeGoalsWithPolicies, pushGoal } from '../_helpers/root-forms.js';
import { LATEST_SCHEMA_VERSION } from '../_helpers/schema-version.js';
import { sqliteStore } from '../_helpers/test-session.js';

const FLOOR_KEY = 'min_compatible_binary';
const ARTIFACT_INDEX = 'idx_delivery_events_artifact_ref';
const CONFIRMS_INDEX = 'idx_delivery_events_confirms_event';
const NEW_INDEXES = [
  ARTIFACT_INDEX,
  CONFIRMS_INDEX,
  'idx_slack_dlq_tenant_id',
  'idx_github_dlq_tenant_id',
  'idx_memories_tenant_dag_parent_created',
];

let home: string;

function withDb<T>(fn: (db: DatabaseSyncLike) => T): T {
  const db = openHippoDb(home);
  try {
    return fn(db);
  } finally {
    closeHippoDb(db);
  }
}

function sqlOf(db: DatabaseSyncLike, name: string): string | undefined {
  // SAFETY: the SELECT names one TEXT column, sql.
  return (db.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`).get(name) as { sql?: string } | undefined)?.sql;
}

function schemaSql(db: DatabaseSyncLike): string[] {
  // SAFETY: the SELECT names one TEXT column, sql.
  const rows = db.prepare(`SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name`).all() as {
    sql: string;
  }[];
  return rows.map((row) => row.sql);
}

function totalChanges(db: DatabaseSyncLike): number {
  // SAFETY: the SELECT names one INTEGER column, n.
  return Number((db.prepare('SELECT total_changes() AS n').get() as { n: number | bigint }).n);
}

function rewindToV65(alsoRun?: (db: DatabaseSyncLike) => void): void {
  withDb((db) => {
    for (const name of NEW_INDEXES) db.exec(`DROP INDEX IF EXISTS ${name}`);
    for (const [table, column] of [
      ['delivery_events', 'artifact_ref'],
      ['delivery_events', 'confirms_event_id'],
      ['goal_stack', 'seq'],
    ] as const) {
      if (tableHasColumn(db, table, column)) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    }
    db.exec('DROP TABLE IF EXISTS api_key_scope_grants');
    db.prepare(`UPDATE meta SET value = '65' WHERE key = 'schema_version'`).run();
    db.exec('PRAGMA user_version = 65');
    alsoRun?.(db);
  });
}

function addEvent(
  db: DatabaseSyncLike,
  session: string,
  extra: { turnSeq?: number; artifactRef?: string; confirms?: number; tenant?: string } = {},
): void {
  db.prepare(
    `INSERT INTO delivery_events (ts, ledger_version, tenant_id, runtime, event_type, surface, store_hash, write_store, session_id, session_state, block_state, turn_seq, artifact_ref, confirms_event_id)
     VALUES (?, 5, ?, 'claude-code', 'prompt-submit', 'hook', 'abcdef0123456789', 'local', ?, 'payload', 'sent', ?, ?, ?)`,
  ).run(
    new Date().toISOString(),
    extra.tenant ?? 'default',
    session,
    extra.turnSeq ?? null,
    extra.artifactRef ?? null,
    extra.confirms ?? null,
  );
}

function addOldBinaryEvent(db: DatabaseSyncLike, session: string): void {
  db.prepare(
    `INSERT INTO delivery_events (ts, ledger_version, runtime, event_type, surface, store_hash, write_store, session_id, session_state, block_state)
     VALUES (?, 4, 'claude-code', 'prompt-submit', 'hook', 'abcdef0123456789', 'local', ?, 'payload', 'sent')`,
  ).run(new Date().toISOString(), session);
}

function addGoalRow(
  db: DatabaseSyncLike,
  goal: { id: string; seq?: number | null; createdAt?: string; session?: string },
): void {
  db.prepare(
    `INSERT INTO goal_stack (id, session_id, tenant_id, goal_name, level, status, created_at, seq)
     VALUES (?, ?, 'default', ?, 0, 'active', ?, ?)`,
  ).run(goal.id, goal.session ?? 's1', goal.id, goal.createdAt ?? '2026-01-01T00:00:00.000Z', goal.seq ?? null);
}

function addOldBinaryGoal(db: DatabaseSyncLike, id: string, createdAt: string): void {
  db.prepare(
    `INSERT INTO goal_stack (id, session_id, tenant_id, goal_name, level, parent_goal_id, status, success_condition, retrieval_policy_id, created_at)
     VALUES (?, 's1', 'default', ?, 0, NULL, 'active', NULL, NULL, ?)`,
  ).run(id, id, createdAt);
}

function seqs(db: DatabaseSyncLike): Record<string, number | null> {
  // SAFETY: the SELECT names exactly these two columns.
  const rows = db.prepare('SELECT id, seq FROM goal_stack ORDER BY rowid').all() as {
    id: string;
    seq: number | null;
  }[];
  return Object.fromEntries(rows.map((row) => [row.id, row.seq]));
}

function columnInfo(db: DatabaseSyncLike, table: string, column: string) {
  // SAFETY: PRAGMA table_info returns these columns for every column of a table.
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as {
    name: string;
    type: string;
    notnull: number;
    dflt_value: string | null;
    pk: number;
  }[];
  return rows.find((row) => row.name === column);
}

beforeEach(() => {
  home = makeRoot('migration-v66');
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('schema v66', () => {
  it('a fresh store has both ledger columns, the seq column, every index and the grants table', () => {
    withDb((db) => {
      expect(getSchemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
      expect([...tableColumns(db, 'delivery_events')]).toEqual(
        expect.arrayContaining(['artifact_ref', 'confirms_event_id']),
      );
      expect(tableHasColumn(db, 'goal_stack', 'seq')).toBe(true);
      expect(sqlOf(db, ARTIFACT_INDEX)).toMatch(
        /UNIQUE INDEX .*\(tenant_id, session_id, artifact_ref\)\s+WHERE artifact_ref IS NOT NULL AND turn_seq IS NOT NULL/s,
      );
      expect(sqlOf(db, CONFIRMS_INDEX)).toMatch(
        /UNIQUE INDEX .*\(tenant_id, session_id, confirms_event_id\)\s+WHERE confirms_event_id IS NOT NULL AND turn_seq IS NOT NULL/s,
      );
      for (const name of NEW_INDEXES) expect(sqlOf(db, name), name).toBeDefined();
      expect(tableExists(db, 'api_key_scope_grants')).toBe(true);
    });
  });

  it('a v65 store gains every column and index, keeps its rows, and leaves the floor alone', () => {
    const floor = withDb((db) => {
      addEvent(db, 's1');
      return getMeta(db, FLOOR_KEY);
    });
    rewindToV65();
    withDb((db) => {
      expect(getSchemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
      expect([...tableColumns(db, 'delivery_events')]).toEqual(
        expect.arrayContaining(['artifact_ref', 'confirms_event_id']),
      );
      expect(tableHasColumn(db, 'goal_stack', 'seq')).toBe(true);
      for (const name of NEW_INDEXES) expect(sqlOf(db, name), name).toBeDefined();
      // SAFETY: the SELECT names exactly these three columns.
      const rows = db.prepare('SELECT session_id, artifact_ref, confirms_event_id FROM delivery_events').all();
      expect(rows).toEqual([{ session_id: 's1', artifact_ref: null, confirms_event_id: null }]);
      expect(getMeta(db, FLOOR_KEY)).toBe(floor);
    });
  });

  it('a v65 store with api_key_scope_grants dropped gets it back with its primary key', () => {
    rewindToV65();
    withDb((db) => {
      expect(tableExists(db, 'api_key_scope_grants')).toBe(true);
      expect(columnInfo(db, 'api_key_scope_grants', 'key_id')?.pk).toBe(1);
      expect(columnInfo(db, 'api_key_scope_grants', 'scope')?.pk).toBe(2);
      const insert = db.prepare(
        `INSERT INTO api_key_scope_grants (key_id, scope, granted_at) VALUES ('k1', 'slack:private:C1', 't')`,
      );
      insert.run();
      expect(() => insert.run()).toThrow(/UNIQUE|PRIMARY KEY/i);
    });
  });

  it('backfills seq from rowid for every existing goal row', () => {
    withDb((db) => {
      for (const id of ['g1', 'g2', 'g3', 'g4']) addGoalRow(db, { id, seq: 9 });
      db.exec(`DELETE FROM goal_stack WHERE id = 'g2'`);
    });
    rewindToV65();
    withDb((db) => {
      expect(seqs(db)).toEqual({ g1: 1, g3: 3, g4: 4 });
    });
  });

  it('a rerun changes no row, no column and no index, and keeps an existing grant', () => {
    withDb((db) => {
      addGoalRow(db, { id: 'g1', seq: 7 });
      db.prepare(
        `INSERT INTO api_key_scope_grants (key_id, scope, granted_at) VALUES ('k1', 'slack:private:C1', 't')`,
      ).run();
      const schema = schemaSql(db);
      const delivery = [...tableColumns(db, 'delivery_events')];
      const before = totalChanges(db);
      v66.up(db, {});
      v66.up(db, {});
      expect(totalChanges(db)).toBe(before);
      expect(schemaSql(db)).toEqual(schema);
      expect([...tableColumns(db, 'delivery_events')]).toEqual(delivery);
      expect(seqs(db)).toEqual({ g1: 7 });
      // SAFETY: the SELECT names one TEXT column, key_id.
      expect(db.prepare('SELECT key_id FROM api_key_scope_grants').all()).toEqual([{ key_id: 'k1' }]);
    });
  });

  it('a store without the ledger, goal and dead-letter tables upgrades without throwing', () => {
    rewindToV65((db) => {
      db.exec('DROP TABLE delivery_candidates');
      db.exec('DROP TABLE delivery_events');
      db.exec('DROP TABLE slack_dlq');
      db.exec('DROP TABLE github_dlq');
      db.exec('DROP TABLE retrieval_policy');
      db.exec('DROP TABLE goal_stack');
    });
    withDb((db) => {
      expect(getSchemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
      expect(tableExists(db, 'delivery_events')).toBe(false);
      expect(tableExists(db, 'goal_stack')).toBe(false);
      expect(sqlOf(db, ARTIFACT_INDEX)).toBeUndefined();
      expect(sqlOf(db, 'idx_slack_dlq_tenant_id')).toBeUndefined();
      expect(sqlOf(db, 'idx_memories_tenant_dag_parent_created')).toBeDefined();
    });
  });

  it('both ledger columns are nullable and an older binary INSERT still writes', () => {
    withDb((db) => {
      for (const column of ['artifact_ref', 'confirms_event_id']) {
        const info = columnInfo(db, 'delivery_events', column);
        expect(info?.notnull, column).toBe(0);
        expect(info?.dflt_value ?? null, column).toBeNull();
      }
      expect(columnInfo(db, 'delivery_events', 'artifact_ref')?.type).toBe('TEXT');
      expect(columnInfo(db, 'delivery_events', 'confirms_event_id')?.type).toBe('INTEGER');
      expect(columnInfo(db, 'goal_stack', 'seq')?.notnull).toBe(0);
      addOldBinaryEvent(db, 's1');
      addOldBinaryGoal(db, 'g1', '2026-01-01T00:00:00.000Z');
      // SAFETY: the SELECT names exactly these two columns.
      expect(db.prepare('SELECT artifact_ref, confirms_event_id FROM delivery_events').all()).toEqual([
        { artifact_ref: null, confirms_event_id: null },
      ]);
      expect(seqs(db)).toEqual({ g1: null });
    });
  });

  it.each([
    ['artifact_ref', (turnSeq?: number) => ({ artifactRef: 'github://x/y/pull/1', turnSeq })],
    ['confirms_event_id', (turnSeq?: number) => ({ confirms: 41, turnSeq })],
  ] as const)(
    'a replay row with no turn_seq never hits the %s index, and a second numbered row does',
    (column, extra) => {
      withDb((db) => {
        addEvent(db, 's1', extra(1));
        expect(() => addEvent(db, 's1', extra(undefined))).not.toThrow();
        expect(() => addEvent(db, 's1', extra(undefined))).not.toThrow();
        expect(() => addEvent(db, 's1', extra(2))).toThrow(new RegExp(`UNIQUE constraint failed:.*${column}`));
        expect(() => addEvent(db, 's2', extra(1))).not.toThrow();
        expect(() => addEvent(db, 's1', { ...extra(3), tenant: 'acme' })).not.toThrow();
      });
    },
  );

  it('rows with no artifact_ref and no confirms_event_id never collide on a numbered turn', () => {
    withDb((db) => {
      addEvent(db, 's1', { turnSeq: 1 });
      addEvent(db, 's1', { turnSeq: 2 });
      addEvent(db, 's1', { turnSeq: 3 });
      // SAFETY: the SELECT names one INTEGER column, n.
      expect(db.prepare('SELECT COUNT(*) AS n FROM delivery_events').get()).toEqual({ n: 3 });
    });
  });
});

describe('goal order', () => {
  function activeIds(session = 's1'): string[] {
    return activeGoalsWithPolicies(home, { tenantId: 'default', sessionId: session }).goals.map((g) => g.id);
  }

  it('a new goal takes the next seq of its own tenant and session in the same INSERT', async () => {
    const first = await pushGoal(home, { tenantId: 'default', sessionId: 's1', goalName: 'one' });
    const second = await pushGoal(home, { tenantId: 'default', sessionId: 's2', goalName: 'two' });
    withDb((db) => addGoalRow(db, { id: 'g-ten', seq: 10, session: 's3' }));
    const third = await pushGoal(home, { tenantId: 'default', sessionId: 's3', goalName: 'three' });
    const fourth = await pushGoal(home, { tenantId: 'default', sessionId: 's1', goalName: 'four' });
    const other = await pushGoal(home, { tenantId: 'acme', sessionId: 's3', goalName: 'five' });
    withDb((db) => {
      expect(seqs(db)).toEqual({
        [first.id]: 1,
        [second.id]: 1,
        'g-ten': 10,
        [third.id]: 11,
        [fourth.id]: 2,
        [other.id]: 1,
      });
    });
  });

  it('a new goal after only older-binary rows starts at 1', async () => {
    withDb((db) => addOldBinaryGoal(db, 'g-old', '2026-01-01T00:00:00.000Z'));
    const next = await pushGoal(home, { tenantId: 'default', sessionId: 's1', goalName: 'next' });
    withDb((db) => {
      expect(seqs(db)).toEqual({ 'g-old': null, [next.id]: 1 });
    });
  });

  it('goals created at the same time follow seq, not rowid or id', () => {
    withDb((db) => {
      addGoalRow(db, { id: 'ga', seq: 3 });
      addGoalRow(db, { id: 'gb', seq: 1 });
      addGoalRow(db, { id: 'gc', seq: 2 });
    });
    expect(activeIds()).toEqual(['gb', 'gc', 'ga']);
  });

  it('a row with no seq comes after the rows with one and falls back to id among its own kind', () => {
    withDb((db) => {
      addGoalRow(db, { id: 'gz' });
      addGoalRow(db, { id: 'gy' });
      addGoalRow(db, { id: 'gx', seq: 5 });
    });
    expect(activeIds()).toEqual(['gx', 'gy', 'gz']);
  });

  it('created_at still comes before seq', () => {
    withDb((db) => {
      addGoalRow(db, { id: 'late', seq: 1, createdAt: '2026-01-01T00:00:09.000Z' });
      addGoalRow(db, { id: 'early', seq: 2, createdAt: '2026-01-01T00:00:01.000Z' });
    });
    expect(activeIds()).toEqual(['early', 'late']);
  });

  it('the depth cap suspends the goal that sorts first among equal timestamps', async () => {
    withDb((db) => {
      addGoalRow(db, { id: 'ga', seq: 3 });
      addGoalRow(db, { id: 'gb', seq: 1 });
      addGoalRow(db, { id: 'gc', seq: 2 });
    });
    const pushed = await pushGoal(home, { tenantId: 'default', sessionId: 's1', goalName: 'over the cap' });
    expect(activeIds().sort()).toEqual(['ga', 'gc', pushed.id].sort());
  });

  it('every goal of a session lists in the same order', async () => {
    withDb((db) => {
      addGoalRow(db, { id: 'ga', seq: 3 });
      addGoalRow(db, { id: 'gb', seq: 1 });
      addGoalRow(db, { id: 'gz' });
    });
    const goals = await sqliteStore(home).goals.sessionGoals('default', 's1');
    expect(goals.map((g) => g.id)).toEqual(['gb', 'ga', 'gz']);
  });
});
