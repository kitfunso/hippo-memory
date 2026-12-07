import type { DatabaseSyncLike } from '../../src/db/index.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { ftsAnyPhrase, phrasesKeptOn } from '../../src/store/sqlite/recall/fts-phrase.js';

export function sqlLowest(
  db: DatabaseSyncLike,
  terms: readonly string[],
  count: number,
): Array<{ rowid: number; score: number }> {
  // SAFETY: the SELECT names both keys of each row.
  return db
    .prepare(
      `SELECT rowid, rank AS score FROM memories_fts WHERE memories_fts MATCH ? AND rank MATCH 'bm25()' ORDER BY rank LIMIT ?`,
    )
    .all(ftsAnyPhrase(terms), count) as Array<{ rowid: number; score: number }>;
}

export function ftsTable(columns: string, rows: readonly string[]): DatabaseSyncLike {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE VIRTUAL TABLE memories_fts USING fts5(id UNINDEXED, content, tags${columns}); BEGIN`);
  const add = db.prepare("INSERT INTO memories_fts (id, content, tags) VALUES (?, ?, '')");
  rows.forEach((content, i) => add.run(String(i + 1), content));
  db.exec('COMMIT');
  phrasesKeptOn(db);
  return db;
}
