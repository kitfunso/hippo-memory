import type { Migration } from './types.js';

// One row for each person and restricted scope an answer showed them. It holds no memory text and no query.
export const v70: Migration = {
  version: 70,
  up: (db) => {
    db.exec(`
        CREATE TABLE IF NOT EXISTS private_reads (
          tenant_id    TEXT NOT NULL,
          owner        TEXT NOT NULL,
          scope        TEXT NOT NULL,
          last_read_at TEXT NOT NULL,
          PRIMARY KEY (tenant_id, owner, scope)
        );
      `);
  },
};
