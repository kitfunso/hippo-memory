import { mulberry32 } from '../../src/base/util/prng.js';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { ftsAnyPhrase, ftsPhrase, phrasesKeptOn } from '../../src/store/sqlite/recall/fts-phrase.js';
import type { SeededRow } from './fts-recall.js';

export const POSTINGS_SQL = 'SELECT rowid AS r, rank AS s';
export const KEPT_TOP_SQL = 'f ON f.rowid = t.value';
export const VOCAB = [
  'alpha',
  'beta',
  'gamma',
  'delta',
  'cache_key',
  'build_step',
  'node',
  'store',
  'recall',
  'ledger',
  'prompt',
  'hook',
  'scope',
  'tenant',
  'worker',
  'reader',
  'writer',
  'index',
  'phrase',
  'token',
  'merge',
  'branch',
  'commit',
  'review',
  'bench',
  'timing',
  'parity',
  'query',
  'filter',
  'window',
];
export const FILTERS = [
  { tenant: 'default', scope: undefined },
  { tenant: 'other', scope: undefined },
  { tenant: 'default', scope: 'proj:a' },
] as const;

function zipfWord(next: () => number): string {
  return VOCAB[Math.min(VOCAB.length - 1, Math.floor(VOCAB.length * next() ** 2.5))]!;
}

export function store(seed: number): SeededRow[] {
  const next = mulberry32(seed);
  const rows = Array.from({ length: 700 }, () => {
    const words = Array.from({ length: 2 + Math.floor(next() * 7) }, () => zipfWord(next));
    const roll = next();
    return {
      content: words.join(' '),
      tenant: roll < 0.2 ? 'other' : 'default',
      scope: roll > 0.8 ? 'proj:a' : null,
    };
  });
  const tied = Array.from({ length: 40 }, () => ({ content: 'alpha cache_key beta' }));
  return [...rows, ...tied];
}

export function prompts(seed: number, count: number): string[][] {
  const next = mulberry32(seed);
  const seen = new Set<string>();
  const out: string[][] = [];
  while (out.length < count) {
    const size = 1 + Math.floor(next() * 5);
    const terms = [...new Set(Array.from({ length: size }, () => zipfWord(next)))];
    const key = [...terms].sort().join(' ');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(terms);
  }
  return out;
}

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

export function sqlRanks(
  db: DatabaseSyncLike,
  terms: readonly string[],
  count: number,
): Array<{ rowid: number; rank: number }> {
  const rows = sqlLowest(db, terms, count);
  let rank = 0;
  return rows.map((row, i) => {
    if (i > 0 && row.score !== rows[i - 1]!.score) rank += 1;
    return { rowid: row.rowid, rank };
  });
}

export function phraseScoresOf(db: DatabaseSyncLike, term: string): Map<number, number> {
  // SAFETY: the SELECT names both keys of each row.
  const rows = db
    .prepare(`SELECT rowid AS id, rank AS score FROM memories_fts WHERE memories_fts MATCH ? AND rank MATCH 'bm25()'`)
    .all(ftsPhrase(term)) as Array<{ id: number; score: number }>;
  return new Map(rows.map((row) => [row.id, row.score]));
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
