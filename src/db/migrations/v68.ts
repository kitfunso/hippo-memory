import { tableExists, tableHasColumn } from '../tables.js';
import type { Migration } from './types.js';

// The caller beside each trace, so a team report can name who recalled a memory.
export const v68: Migration = {
  version: 68,
  up: (db) => {
    // The team report finds the memory that each memory replaced.
    db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_superseded_by
        ON memories(tenant_id, superseded_by) WHERE superseded_by IS NOT NULL`);
    if (!tableExists(db, 'recall_traces')) return;
    if (!tableHasColumn(db, 'recall_traces', 'actor')) {
      db.exec('ALTER TABLE recall_traces ADD COLUMN actor TEXT');
    }
  },
};
