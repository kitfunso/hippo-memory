import type { Migration } from './types.js';

// An ask is its own record, not a card: the card tables and their statuses stay as they are. Each CHECK
// names two columns, since the schema proof visits every value of every column a CHECK names.
const AGENT_ASKS_SCHEMA_SQL = `
        CREATE TABLE IF NOT EXISTS agent_asks (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          tenant_id     TEXT NOT NULL DEFAULT 'default',
          session_id    TEXT NOT NULL,
          session_name  TEXT NOT NULL,
          card_id       TEXT REFERENCES cards(id),
          kind          TEXT NOT NULL CHECK (kind IN ('choice', 'text', 'gpu')),
          question      TEXT NOT NULL,
          context       TEXT,
          options       TEXT NOT NULL DEFAULT '[]',
          pick          TEXT,
          yes_line      TEXT,
          status        TEXT NOT NULL CHECK (status IN ('open', 'answered', 'closed')),
          answer        TEXT,
          answered_by   TEXT,
          created_at    TEXT NOT NULL,
          answered_at   TEXT,
          picked_at     TEXT,
          reminded_at   TEXT,
          waiter_at     TEXT,
          CHECK (status <> 'answered' OR answer IS NOT NULL),
          CHECK (status <> 'answered' OR answered_by IS NOT NULL),
          CHECK (kind <> 'choice' OR pick IS NOT NULL)
        );
        CREATE INDEX IF NOT EXISTS idx_agent_asks_open
          ON agent_asks(tenant_id, status, created_at);
      `;

export const v68: Migration = {
  version: 68,
  up: (db) => {
    db.exec(AGENT_ASKS_SCHEMA_SQL);
  },
};
