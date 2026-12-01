import { describe, expect, it } from 'vitest';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import {
  ftsAnyPhrase,
  keptPhraseRows,
  phrasesKeptOn,
  type ScoredRowid,
} from '../../src/store/sqlite/recall/fts-phrase.js';
import { DatabaseSync, type DatabaseSyncLike } from '../../src/db/sqlite.js';
import { countMatching, recordStatements } from '../_helpers/count-statements.js';

const MIB = 1024 * 1024;

function ftsTable(columns: string, rows: readonly string[]): DatabaseSyncLike {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE VIRTUAL TABLE memories_fts USING fts5(${columns}); BEGIN`);
  const add = db.prepare("INSERT INTO memories_fts (id, content, tags) VALUES (?, ?, '')");
  rows.forEach((content, i) => add.run(String(i + 1), content));
  db.exec('COMMIT');
  expect(phrasesKeptOn(db)).toBe(false);
  expect(phrasesKeptOn(db)).toBe(true);
  return db;
}

function sqlLowest(db: DatabaseSyncLike, terms: readonly string[], count: number): ScoredRowid[] {
  // SAFETY: the SELECT names both keys of each row.
  const rows = db
    .prepare(
      "SELECT rowid AS rowid, rank AS score FROM memories_fts WHERE memories_fts MATCH ? AND rank MATCH 'bm25()' ORDER BY rank LIMIT ?",
    )
    .all(ftsAnyPhrase(terms), count) as Array<{ rowid: number; score: number }>;
  return rows.map(({ rowid, score }) => ({ rowid, score }));
}

function collectGarbage(): void {
  setFlagsFromString('--expose-gc');
  // SAFETY: --expose-gc puts a gc() function on every new context's global.
  (runInNewContext('gc') as () => void)();
}

function median(times: readonly number[]): number {
  return [...times].sort((a, b) => a - b)[times.length >> 1]!;
}

describe('FTS kept phrase rows: one work budget per search', () => {
  it('keeps only the phrase scores a row has, so 999 absent terms add no heap per matching row', () => {
    const rows = Array.from({ length: 12_000 }, (_, i) => {
      const hits = i < 40 ? i + 1 : 1;
      return `${'anchor '.repeat(hits)}${'padding '.repeat(50 - hits)}`;
    });
    const db = ftsTable('id UNINDEXED, content, tags', rows);
    const terms = ['anchor', ...Array.from({ length: 999 }, (_, i) => `absent${i}`)];
    expect(keptPhraseRows(db, terms, 30)).not.toBeNull();
    collectGarbage();
    const before = process.memoryUsage().heapUsed;
    const kept = keptPhraseRows(db, terms, 30);
    const grown = (process.memoryUsage().heapUsed - before) / MIB;
    expect(kept).toEqual(sqlLowest(db, terms, 30));
    expect(grown).toBeLessThan(16);
  });

  it('takes the whole-query sort, and never throws, when the index keeps no row sizes (columnsize=0) and two rows tie', () => {
    const db = ftsTable('id UNINDEXED, content, tags, columnsize=0', ['anchor', 'anchor', 'other']);
    expect(sqlLowest(db, ['anchor'], 1)).toHaveLength(1);
    expect(keptPhraseRows(db, ['anchor'], 1)).toBeNull();
  });

  it('gives no rows for a request of zero rows, before any phrase work', () => {
    const db = ftsTable('id UNINDEXED, content, tags', ['anchor', 'anchor two']);
    expect(keptPhraseRows(db, ['anchor'], 1)).not.toBeNull();
    const { result, statements } = recordStatements(() => keptPhraseRows(db, ['anchor'], 0));
    expect(result).toEqual([]);
    expect(statements).toEqual([]);
  });

  it('falls back before reading row sizes when the rows tied near the cut pass the budget', () => {
    const db = ftsTable(
      'id UNINDEXED, content, tags',
      Array.from({ length: 8_000 }, () => 'alpha beta'),
    );
    keptPhraseRows(db, ['alpha'], 1);
    const { result, statements } = recordStatements(() => keptPhraseRows(db, ['alpha', 'beta'], 600));
    expect(result).toBeNull();
    expect(countMatching(statements, 'memories_fts_docsize')).toBe(0);
  });

  it('is not slower than the whole-query sort on 15,000 matches of two terms, most of them tied', () => {
    const db = ftsTable(
      'id UNINDEXED, content, tags',
      Array.from({ length: 15_000 }, (_, i) => (i < 250 ? 'alpha beta alpha beta' : 'alpha beta')),
    );
    const terms = ['alpha', 'beta'];
    keptPhraseRows(db, ['alpha'], 1);
    keptPhraseRows(db, ['beta'], 1);
    const warm = (): ScoredRowid[] => keptPhraseRows(db, terms, 600) ?? sqlLowest(db, terms, 600);
    expect(warm()).toEqual(sqlLowest(db, terms, 600));
    const ours: number[] = [];
    const theirs: number[] = [];
    for (let i = 0; i < 20; i++) {
      let start = performance.now();
      warm();
      ours.push(performance.now() - start);
      start = performance.now();
      sqlLowest(db, terms, 600);
      theirs.push(performance.now() - start);
    }
    expect(median(ours)).toBeLessThan(median(theirs) * 1.25);
  });
});
