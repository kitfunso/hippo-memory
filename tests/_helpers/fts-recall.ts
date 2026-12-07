import { Layer } from '../../src/base/memory/entry.js';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import { writeEntryDbOnly } from '../../src/store/sqlite/entries/entry-writes.js';
import { createMemory } from './default-half-life-memory.js';

export function seedRows(db: DatabaseSyncLike, rows: readonly { readonly content: string }[]): void {
  db.exec('BEGIN');
  for (const row of rows) {
    const entry = createMemory(row.content, {
      layer: Layer.Buffer,
      confidence: 'observed',
      kind: 'raw',
      tenantId: 'default',
      scope: null,
      tags: [],
    });
    writeEntryDbOnly(db, entry);
  }
  db.exec('COMMIT');
}
