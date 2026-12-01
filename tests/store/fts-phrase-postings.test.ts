import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { closeHippoDb, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { mulberry32 } from '../../src/base/util/prng.js';
import { ftsAnyPhrase, keptPhraseRows, phrasesKeptOn } from '../../src/store/sqlite/recall/fts-phrase.js';
import { listRecallEntries } from '../../src/store/sqlite/recall/search-rows.js';
import { countMatching, recordStatements } from '../_helpers/count-statements.js';
import { recallAgainstToday, seedRows, TOP_ROWS_SQL, type SeededRow } from '../_helpers/fts-recall.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';

// SAFETY: node:sqlite has no bundled types; `all` takes SQL params and returns the rows.
const { StatementSync } = createRequire(import.meta.url)('node:sqlite') as {
  StatementSync: { prototype: { sourceSQL: string; all(...params: unknown[]): unknown[] } };
};

const POSTINGS_SQL = 'SELECT rowid AS r, rank AS s';
const KEPT_TOP_SQL = 'f ON f.rowid = t.value';
const VOCAB = [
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
const FILTERS = [
  { tenant: 'default', scope: undefined },
  { tenant: 'other', scope: undefined },
  { tenant: 'default', scope: 'proj:a' },
] as const;

function zipfWord(next: () => number): string {
  return VOCAB[Math.min(VOCAB.length - 1, Math.floor(VOCAB.length * next() ** 2.5))]!;
}

function store(seed: number): SeededRow[] {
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

function prompts(seed: number, count: number): string[][] {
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

function sqlLowest(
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

function beforeLast(rows: ReadonlyArray<{ rowid: number; score: number }>): number[] {
  const last = rows.at(-1)?.score;
  return rows
    .filter((row) => row.score !== last)
    .map((row) => row.rowid)
    .sort((a, b) => a - b);
}

describe("FTS top rows from each phrase's own bm25", () => {
  let root: string;
  let db: DatabaseSyncLike;
  beforeEach(() => {
    root = makeRoot('fts-phrase-postings');
    db = openHippoDb(root);
    seedRows(db, store(20261201));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    closeHippoDb(db);
    removeDir(root);
  });

  it('gives the scores of the whole-query bm25 sort, in order, on 220 distinct prompts', () => {
    expect(phrasesKeptOn(db)).toBe(false);
    expect(phrasesKeptOn(db)).toBe(true);
    for (const terms of prompts(7, 220)) {
      for (const count of [3, 30, 300]) {
        const sql = sqlLowest(db, terms, count);
        const sums = keptPhraseRows(db, terms, count) ?? [];
        expect(sums.map((row) => row.score)).toEqual(sql.map((row) => row.score));
        expect(beforeLast(sums)).toEqual(beforeLast(sql));
      }
    }
  });

  it('answers 400 distinct prompts with the rows of the full sort, through every filter, cold and then from the kept phrases', () => {
    const paths = { top: 0, fullSort: 0 };
    const suite = prompts(11, 400).map((terms, i) => ({
      terms,
      filter: FILTERS[i % 3 === 2 ? 1 + (i % 2) : 0]!,
      limit: i % 2 === 0 ? 10 : 3,
    }));
    const expected = suite.map(({ terms, filter, limit }) => {
      const run = recallAgainstToday(db, terms, limit, filter.scope, filter.tenant);
      expect(run.ids).toEqual(run.expected);
      paths[run.fellBack ? 'fullSort' : 'top'] += 1;
      return run.expected;
    });
    const { result: warm, statements } = recordStatements(() =>
      suite.map(({ terms, filter, limit }) =>
        listRecallEntries(db, terms.join(' '), {
          limit,
          tenantId: filter.tenant,
          requestedScope: filter.scope,
        }).map((e) => e.id),
      ),
    );
    expect(warm).toEqual(expected);
    expect(countMatching(statements, POSTINGS_SQL)).toBe(0);
    expect(countMatching(statements, KEPT_TOP_SQL)).toBeGreaterThan(200);
    expect(paths.top).toBeGreaterThan(200);
    expect(paths.fullSort).toBeGreaterThan(0);
  });

  it('drops the kept phrases when another connection commits a write', () => {
    recallAgainstToday(db, ['alpha', 'zebra_zone'], 5);
    const before = recallAgainstToday(db, ['alpha', 'zebra_zone'], 5);
    expect(before.fellBack).toBe(false);
    const other = openHippoDb(root);
    try {
      seedRows(other, [{ content: 'zebra_zone one' }, { content: 'zebra_zone two' }]);
    } finally {
      closeHippoDb(other);
    }
    const first = recallAgainstToday(db, ['alpha', 'zebra_zone'], 5);
    const { result: kept, statements } = recordStatements(() =>
      listRecallEntries(db, 'alpha zebra_zone', { limit: 5, tenantId: 'default' }),
    );
    expect(countMatching(statements, KEPT_TOP_SQL)).toBe(1);
    expect(first.ids).toEqual(first.expected);
    expect(kept.map((e) => e.id)).toEqual(first.expected);
    expect(first.ids.filter((id) => !before.ids.includes(id))).toHaveLength(2);
  });

  it('a write committed between reading the phrases and the top rows statement stays out of that answer and reaches the next', () => {
    const terms = ['alpha', 'zebra_zone'];
    recallAgainstToday(db, terms, 5);
    const before = recallAgainstToday(db, terms, 5);
    expect(before.ids).toEqual(before.expected);
    expect(before.fellBack).toBe(false);
    const all = StatementSync.prototype.all;
    let armed = true;
    vi.spyOn(StatementSync.prototype, 'all').mockImplementation(function (this: { sourceSQL: string }, ...params) {
      if (armed && this.sourceSQL.includes(KEPT_TOP_SQL)) {
        armed = false;
        const other = openHippoDb(root);
        try {
          seedRows(other, [{ content: 'zebra_zone one' }, { content: 'zebra_zone two' }]);
        } finally {
          closeHippoDb(other);
        }
      }
      return all.apply(this, params);
    });
    const during = listRecallEntries(db, terms.join(' '), { limit: 5, tenantId: 'default' });
    vi.restoreAllMocks();
    expect(armed).toBe(false);
    expect(during.map((e) => e.id)).toEqual(before.ids);
    const after = recallAgainstToday(db, terms, 5);
    expect(after.ids).toEqual(after.expected);
    expect(after.ids).not.toEqual(before.ids);
    expect(recallAgainstToday(db, terms, 5).ids).toEqual(after.expected);
  });

  it("inside a caller's transaction it takes the whole-query top rows, with the same rows", () => {
    recallAgainstToday(db, ['alpha', 'node'], 5);
    const outside = recallAgainstToday(db, ['alpha', 'node'], 5);
    expect(outside.ids).toEqual(outside.expected);
    db.exec('BEGIN');
    try {
      const { result, statements } = recordStatements(() =>
        listRecallEntries(db, 'alpha node', { limit: 5, tenantId: 'default' }),
      );
      expect(result.map((e) => e.id)).toEqual(outside.expected);
      expect(countMatching(statements, KEPT_TOP_SQL)).toBe(0);
      expect(countMatching(statements, TOP_ROWS_SQL)).toBe(1);
    } finally {
      db.exec('COMMIT');
    }
  });
});
