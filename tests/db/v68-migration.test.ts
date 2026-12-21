import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { closeHippoDb, getSchemaVersion, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { v68 } from '../../src/db/migrations/v68.js';
import { makeRoot } from '../_helpers/make-root.js';
import { LATEST_SCHEMA_VERSION } from '../_helpers/schema-version.js';

let home: string;

function withDb<T>(fn: (db: DatabaseSyncLike) => T): T {
  const db = openHippoDb(home);
  try {
    return fn(db);
  } finally {
    closeHippoDb(db);
  }
}

function objects(db: DatabaseSyncLike): string[] {
  // SAFETY: the SELECT names one TEXT column, name.
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE name IN ('agent_asks', 'idx_agent_asks_open') ORDER BY name")
    .all() as { name: string }[];
  return rows.map((row) => row.name);
}

interface AskRow {
  kind: string;
  status: string;
  pick?: string;
  answer?: string;
  answeredBy?: string;
}

function insertAsk(db: DatabaseSyncLike, { kind, status, pick, answer, answeredBy }: AskRow): void {
  db.prepare(
    `INSERT INTO agent_asks (session_id, session_name, kind, question, status, created_at, pick, answer, answered_by)
     VALUES ('s', 'w', ?, 'q', ?, 't', ?, ?, ?)`,
  ).run(kind, status, pick ?? null, answer ?? null, answeredBy ?? null);
}

function rewindToV67WithCard(db: DatabaseSyncLike): void {
  db.exec('DROP INDEX idx_agent_asks_open');
  db.exec('DROP TABLE agent_asks');
  db.prepare(
    "INSERT INTO cards (id, title, status, created_at, updated_at) VALUES ('card_1', 'Ship', 'ready', 't', 't')",
  ).run();
  db.prepare("UPDATE meta SET value = '67' WHERE key = 'schema_version'").run();
  db.exec('PRAGMA user_version = 67');
}

beforeEach(() => {
  home = makeRoot('v68-migration');
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('migration v68, the agent_asks table', () => {
  it('is on a fresh store, with its index and the two checks that refuse a contradictory row', () => {
    withDb((db) => {
      expect([getSchemaVersion(db), objects(db)]).toEqual([
        LATEST_SCHEMA_VERSION,
        ['agent_asks', 'idx_agent_asks_open'],
      ]);
      insertAsk(db, { kind: 'text', status: 'open' });
      insertAsk(db, { kind: 'text', status: 'answered', answer: 'a', answeredBy: 'k' });
      const refused: AskRow[] = [
        { kind: 'text', status: 'answered', answeredBy: 'k' },
        { kind: 'text', status: 'answered', answer: 'a' },
        { kind: 'choice', status: 'open' },
        { kind: 'maybe', status: 'open' },
        { kind: 'text', status: 'gone' },
      ];
      for (const row of refused) expect(() => insertAsk(db, row)).toThrow(/CHECK constraint failed/);
    });
  });

  it('upgrades a v67 store that holds a card, leaves the card alone and starts with no asks', () => {
    withDb(rewindToV67WithCard);
    withDb((db) => {
      expect([getSchemaVersion(db), objects(db)]).toEqual([
        LATEST_SCHEMA_VERSION,
        ['agent_asks', 'idx_agent_asks_open'],
      ]);
      expect(db.prepare('SELECT id, title, status, tenant_id FROM cards').all()).toEqual([
        { id: 'card_1', title: 'Ship', status: 'ready', tenant_id: 'default' },
      ]);
      expect(db.prepare('SELECT COUNT(*) AS n FROM agent_asks').get()).toEqual({ n: 0 });
    });
  });

  it('makes the table by itself on an empty database, and a second run changes nothing', () => {
    const scratch = new DatabaseSync(':memory:');
    try {
      v68.up(scratch);
      const once = objects(scratch);
      v68.up(scratch);
      expect([once, objects(scratch)]).toEqual([['agent_asks', 'idx_agent_asks_open'], once]);
    } finally {
      scratch.close();
    }
  });
});
