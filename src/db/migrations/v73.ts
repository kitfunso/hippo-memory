import type { Migration } from './types.js';

// The keyed marks of the words that a person deleted: no text, and no hash without the store's key.
export const v73: Migration = {
  version: 73,
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS forgotten_values (
        tenant_id TEXT NOT NULL,
        mark TEXT NOT NULL,
        root TEXT NOT NULL,
        words INTEGER NOT NULL,
        forgotten_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, mark, root)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_forgotten_values_words
        ON forgotten_values(tenant_id, words, forgotten_at);
    `);
  },
};
