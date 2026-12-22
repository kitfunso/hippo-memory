import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { closeHippoDb, getSchemaVersion, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { v30 } from '../../src/db/migrations/v30.js';
import { v32 } from '../../src/db/migrations/v32.js';
import { v33 } from '../../src/db/migrations/v33.js';
import { v34 } from '../../src/db/migrations/v34.js';
import { v35 } from '../../src/db/migrations/v35.js';
import { v36 } from '../../src/db/migrations/v36.js';
import { LATEST_SCHEMA_VERSION } from '../_helpers/schema-version.js';
import { makeRoot } from '../_helpers/make-root.js';

const V67_TRIGGER = /_supersede_(tenant_match_insert|tenant_match_update|successor_tenant_update)$/;

let home: string;

function withDb<T>(fn: (db: DatabaseSyncLike) => T): T {
  const db = openHippoDb(home);
  try {
    return fn(db);
  } finally {
    closeHippoDb(db);
  }
}

function v66Triggers(): string[] {
  const scratch = new DatabaseSync(':memory:');
  try {
    for (const migration of [v30, v32, v33, v34, v35, v36]) migration.up(scratch);
    // SAFETY: the SELECT names one TEXT column, sql.
    const rows = scratch
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%_supersede_tenant_match_update'")
      .all() as { sql: string }[];
    return rows.map((row) => row.sql);
  } finally {
    scratch.close();
  }
}

function names(db: DatabaseSyncLike, type: string): string[] {
  // SAFETY: the SELECT names one TEXT column, name.
  const rows = db.prepare('SELECT name FROM sqlite_master WHERE type = ? ORDER BY name').all(type) as {
    name: string;
  }[];
  return rows.map((row) => row.name);
}

function rewindToV66WithCrossLink(db: DatabaseSyncLike): void {
  for (const name of names(db, 'trigger').filter((n) => V67_TRIGGER.test(n))) db.exec(`DROP TRIGGER ${name}`);
  for (const name of names(db, 'index').filter((n) => n.endsWith('_superseded_by'))) db.exec(`DROP INDEX ${name}`);
  for (const sql of v66Triggers()) db.exec(sql);
  const decision = db.prepare(
    "INSERT INTO decisions (id, tenant_id, decision_text, status, superseded_by, created_at) VALUES (?, ?, 'd', ?, ?, 't')",
  );
  decision.run(2, 'other', 'active', null);
  decision.run(1, 'default', 'superseded', 2);
  db.prepare("UPDATE meta SET value = '66' WHERE key = 'schema_version'").run();
  db.exec('PRAGMA user_version = 66');
}

function supersede(db: DatabaseSyncLike, replaced: number, id: number, tenant: string): number {
  db.prepare("INSERT INTO decisions (id, tenant_id, decision_text, created_at) VALUES (?, ?, 'd', 't')").run(
    id,
    tenant,
  );
  return Number(
    db
      .prepare(
        `UPDATE decisions SET status = 'superseded', superseded_by = ?, superseded_at = 't'
         WHERE id = ? AND tenant_id = ? AND status = 'active' AND id != ?`,
      )
      .run(id, replaced, tenant, id).changes,
  );
}

beforeEach(() => {
  home = makeRoot('v67-migration');
  withDb(rewindToV66WithCrossLink);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('migration v67 on a v66 store that already holds a cross-tenant supersede link', () => {
  it('upgrades without touching the old link, keeps same-tenant supersedes working, and refuses a new cross link', () => {
    withDb((db) => {
      expect(getSchemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
      const link = db
        .prepare('SELECT id, tenant_id, superseded_by FROM decisions WHERE id IN (1, 2) ORDER BY id')
        .all();
      expect(link).toEqual([
        { id: 1, tenant_id: 'default', superseded_by: 2 },
        { id: 2, tenant_id: 'other', superseded_by: null },
      ]);
      expect(supersede(db, 2, 3, 'other')).toBe(1);
      expect(() =>
        db
          .prepare(
            "INSERT INTO decisions (tenant_id, decision_text, superseded_by, created_at) VALUES ('default', 'd', 3, 't')",
          )
          .run(),
      ).toThrow('decisions.superseded_by must reference a decision in the same tenant');
      expect(() => db.prepare("UPDATE decisions SET tenant_id = 'default' WHERE id = 3").run()).toThrow(
        'decisions.tenant_id must match the tenant of each decision it supersedes',
      );
    });
  });
});
