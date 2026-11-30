import { tableExists, tableHasColumn } from '../tables.js';
import type { DatabaseSyncLike } from '../sqlite.js';
import type { Migration } from './types.js';

const LEDGER_LINKS = [
  ['artifact_ref', 'TEXT', 'idx_delivery_events_artifact_ref'],
  ['confirms_event_id', 'INTEGER', 'idx_delivery_events_confirms_event'],
] as const;

function addLedgerLinks(db: DatabaseSyncLike): void {
  if (!tableExists(db, 'delivery_events')) return;
  for (const [column, type, index] of LEDGER_LINKS) {
    if (!tableHasColumn(db, 'delivery_events', column)) {
      db.exec(`ALTER TABLE delivery_events ADD COLUMN ${column} ${type}`);
    }
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${index}
        ON delivery_events(tenant_id, session_id, ${column})
        WHERE ${column} IS NOT NULL AND turn_seq IS NOT NULL`);
  }
}

function addGoalSeq(db: DatabaseSyncLike): void {
  if (!tableExists(db, 'goal_stack')) return;
  if (!tableHasColumn(db, 'goal_stack', 'seq')) {
    db.exec('ALTER TABLE goal_stack ADD COLUMN seq INTEGER');
  }
  db.exec('UPDATE goal_stack SET seq = rowid WHERE seq IS NULL');
}

function addDlqIndexes(db: DatabaseSyncLike): void {
  for (const table of ['slack_dlq', 'github_dlq']) {
    if (!tableExists(db, table)) continue;
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_tenant_id ON ${table}(tenant_id, id)`);
  }
}

export const v66: Migration = {
  version: 66,
  up: (db) => {
    addLedgerLinks(db);
    addGoalSeq(db);
    db.exec(`
        CREATE TABLE IF NOT EXISTS api_key_scope_grants (
          key_id     TEXT NOT NULL,
          scope      TEXT NOT NULL,
          granted_at TEXT NOT NULL,
          PRIMARY KEY(key_id, scope)
        );
      `);
    addDlqIndexes(db);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_tenant_dag_parent_created
        ON memories(tenant_id, dag_parent_id, created, id)
        WHERE dag_parent_id IS NOT NULL`);
  },
};
