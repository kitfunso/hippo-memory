import { describe, expect, it } from 'vitest';
import {
  closeHippoDb,
  getMeta,
  getSchemaVersion,
  openHippoDb,
  setMeta,
  type DatabaseSyncLike,
} from '../../src/db/index.js';
import { v65 } from '../../src/db/migrations/v65.js';
import type { QueryAuditOptions } from '../../src/base/ports/store/audit.js';
import { listAuditEvents } from '../../src/store/sqlite/audit/audit.js';
import { initStore } from '../../src/store/sqlite/runtime/handles.js';
import { recordStatements } from '../_helpers/count-statements.js';
import { makeRoot } from '../_helpers/make-root.js';
import { LATEST_SCHEMA_VERSION } from '../_helpers/schema-version.js';

const FLOOR_KEY = 'min_compatible_binary';
const ACTOR_TS = 'idx_audit_log_tenant_actor_ts';
const ACTOR_OP_TS = 'idx_audit_log_tenant_actor_op_ts';
const TENANT_TS = 'idx_audit_log_tenant_ts';
const TENANT_OP_TS = 'idx_audit_log_tenant_op_ts';

function withDb<T>(root: string, fn: (db: DatabaseSyncLike) => T): T {
  const db = openHippoDb(root);
  try {
    return fn(db);
  } finally {
    closeHippoDb(db);
  }
}

function toV64(db: DatabaseSyncLike): void {
  db.exec(`DROP INDEX IF EXISTS ${ACTOR_TS}`);
  db.exec(`DROP INDEX IF EXISTS ${ACTOR_OP_TS}`);
  setMeta(db, 'schema_version', '64');
  db.exec('PRAGMA user_version = 64');
}

function auditIndexes(db: DatabaseSyncLike): string[] {
  // SAFETY: the SELECT names one TEXT column, name.
  const rows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'audit_log' ORDER BY name`)
    .all() as { name: string }[];
  return rows.map((row) => row.name);
}

function auditIndexSql(db: DatabaseSyncLike): string[] {
  // SAFETY: the SELECT names one TEXT column, sql.
  const rows = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'audit_log' ORDER BY name`)
    .all() as { sql: string | null }[];
  return rows.map((row) => row.sql ?? '');
}

function planOf(db: DatabaseSyncLike, opts: QueryAuditOptions): string {
  const { statements } = recordStatements(() => listAuditEvents(db, opts));
  const sql = statements.find((statement) => statement.includes('FROM audit_log'));
  if (sql === undefined) throw new Error('listAuditEvents prepared no audit_log read');
  // SAFETY: an EXPLAIN QUERY PLAN row carries a TEXT detail column.
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
  return rows.map((row) => row.detail).join(' | ');
}

const AFTER = { key: '2020-01-01T00:00:05.000Z', id: 5 };
const SINCE = '2020-01-01T00:00:00.000Z';

const READS = [
  ['a member plain read', { actor: 'a' }, ACTOR_TS],
  ['a member read since a time', { actor: 'a', since: SINCE }, ACTOR_TS],
  ['a member read below a cursor', { actor: 'a', after: AFTER }, ACTOR_TS],
  ['a member read of one op', { actor: 'a', op: 'remember' }, ACTOR_OP_TS],
  ['an admin plain read', {}, TENANT_TS],
  ['an admin read of one op', { op: 'remember' }, TENANT_OP_TS],
] as const satisfies readonly (readonly [string, Omit<QueryAuditOptions, 'tenantId'>, string])[];

function seedRows(db: DatabaseSyncLike): void {
  const insert = db.prepare(
    `INSERT INTO audit_log (ts, tenant_id, actor, op, target_id, metadata_json) VALUES (?, 'acme', ?, ?, ?, '{}')`,
  );
  for (let i = 0; i < 60; i++) {
    insert.run(
      `2020-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
      i % 3 === 0 ? 'a' : 'b',
      i % 2 === 0 ? 'remember' : 'recall',
      `t${i}`,
    );
  }
}

function expectPlans(db: DatabaseSyncLike): void {
  for (const [label, query, index] of READS) {
    const plan = planOf(db, { tenantId: 'acme', ...query });
    expect(plan, label).toMatch(new RegExp(`USING INDEX ${index} \\(`));
  }
}

describe('migration v65', () => {
  it('adds both audit indexes, runs twice safely, and leaves min_compatible_binary alone', () => {
    const root = makeRoot('migration-v65-adds');
    const floor = withDb(root, (db) => {
      toV64(db);
      expect(auditIndexes(db)).not.toContain(ACTOR_TS);
      expect(auditIndexes(db)).not.toContain(ACTOR_OP_TS);
      return getMeta(db, FLOOR_KEY);
    });

    initStore(root);

    withDb(root, (db) => {
      expect(getSchemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
      expect(auditIndexes(db)).toEqual(expect.arrayContaining([ACTOR_TS, ACTOR_OP_TS]));
      expect(getMeta(db, FLOOR_KEY)).toBe(floor);
      const indexes = auditIndexSql(db);
      v65.up(db);
      v65.up(db);
      expect(auditIndexSql(db)).toEqual(indexes);
      expect(getMeta(db, FLOOR_KEY)).toBe(floor);
    });
  });

  it('serves a member read from the actor indexes and an admin read from the tenant indexes, built in either order', () => {
    const root = makeRoot('migration-v65-plans');
    withDb(root, (db) => {
      seedRows(db);
      toV64(db);
      v65.up(db);
      expectPlans(db);

      toV64(db);
      db.exec(`CREATE INDEX ${ACTOR_OP_TS} ON audit_log(tenant_id, actor, op, ts DESC, id DESC)`);
      db.exec(`CREATE INDEX ${ACTOR_TS} ON audit_log(tenant_id, actor, ts DESC, id DESC)`);
      expectPlans(db);
    });
  });
});
