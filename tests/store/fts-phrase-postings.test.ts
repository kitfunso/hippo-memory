import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { closeHippoDb, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import {
  ftsPhrase,
  keptPhraseRows,
  phrasesKeptOn,
  type PhraseLimits,
} from '../../src/store/sqlite/recall/fts-phrase.js';
import { listRecallEntries } from '../../src/store/sqlite/recall/search-rows.js';
import { countMatching, recordStatements } from '../_helpers/count-statements.js';
import { ftsTable, KEPT_TOP_SQL, POSTINGS_SQL, sqlLowest, store, VOCAB } from '../_helpers/fts-phrase-fixture.js';
import { recallAgainstToday, seedRows, TOP_ROWS_SQL } from '../_helpers/fts-recall.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';

// SAFETY: node:sqlite has no bundled types; `all` takes SQL params and returns the rows.
const { StatementSync } = createRequire(import.meta.url)('node:sqlite') as {
  StatementSync: { prototype: { sourceSQL: string; all(...params: unknown[]): unknown[] } };
};

const WIDE = 1_000_000;

describe('FTS phrase rows kept on a connection', () => {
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

  function matches(term: string): number {
    // SAFETY: count(*) with no GROUP BY answers one row.
    const row = db
      .prepare('SELECT count(*) AS n FROM memories_fts WHERE memories_fts MATCH ?')
      .get(ftsPhrase(term)) as {
      n: number;
    };
    return row.n;
  }

  function phraseBytes(term: string): number {
    return 128 + ftsPhrase(term).length * 2 + matches(term) * 16;
  }

  function readsPerCall(calls: readonly string[][], limits: PhraseLimits): Array<[number, boolean]> {
    expect(phrasesKeptOn(db)).toBe(false);
    return calls.map((terms) => {
      const { result, statements } = recordStatements(() => keptPhraseRows(db, terms, 30, limits));
      return [countMatching(statements, POSTINGS_SQL), result !== null];
    });
  }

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

  it('a write committed while a missed phrase is read stays out of that answer, though its rows would rank, and reaches the next', () => {
    const terms = ['alpha', 'zebra_zone'];
    recallAgainstToday(db, ['alpha'], 5);
    recallAgainstToday(db, ['alpha'], 5);
    const reference = openHippoDb(root);
    const before = recallAgainstToday(reference, terms, 5);
    const all = StatementSync.prototype.all;
    let armed = true;
    let keptTops = 0;
    vi.spyOn(StatementSync.prototype, 'all').mockImplementation(function (this: { sourceSQL: string }, ...params) {
      if (this.sourceSQL.includes(KEPT_TOP_SQL)) keptTops += 1;
      if (armed && this.sourceSQL.includes(POSTINGS_SQL) && params[0] === ftsPhrase('zebra_zone')) {
        armed = false;
        seedRows(reference, [{ content: 'zebra_zone one' }, { content: 'zebra_zone two' }]);
      }
      return all.apply(this, params);
    });
    const during = listRecallEntries(db, terms.join(' '), { limit: 5, tenantId: 'default' });
    vi.restoreAllMocks();
    closeHippoDb(reference);
    expect(armed).toBe(false);
    expect(keptTops).toBe(1);
    expect(during.map((e) => e.id)).toEqual(before.expected);
    const after = recallAgainstToday(db, terms, 5);
    expect(after.ids).toEqual(after.expected);
    expect(after.ids.filter((id) => !before.expected.includes(id))).toHaveLength(2);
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

  it('keeps no phrase larger than the byte budget, and reads it again on each call', () => {
    const limits = { bytes: phraseBytes('beta') - 1, work: WIDE };
    expect(readsPerCall([['beta'], ['beta']], limits)).toEqual([
      [1, true],
      [1, true],
    ]);
  });

  it('counts the phrase text against the byte budget', () => {
    const long = `zz${'q'.repeat(5000)}`;
    expect(matches(long)).toBe(0);
    const limits = { bytes: phraseBytes(long) - 1, work: WIDE };
    expect(readsPerCall([[long], [long], ['zzshort'], ['zzshort']], limits)).toEqual([
      [1, true],
      [1, true],
      [1, true],
      [0, true],
    ]);
  });

  it('drops the least recently used phrase first, and a hit makes a phrase the most recently used', () => {
    const limits = { bytes: phraseBytes('beta') + phraseBytes('gamma') + phraseBytes('delta') - 1, work: WIDE };
    expect(readsPerCall([['beta'], ['gamma'], ['beta'], ['delta'], ['beta'], ['gamma']], limits)).toEqual([
      [1, true],
      [1, true],
      [0, true],
      [1, true],
      [0, true],
      [1, true],
    ]);
  });

  it('a phrase with more rows than the miss budget takes the whole-query sort, and is not read again', () => {
    const limits = { bytes: WIDE * 16, work: matches('alpha') - 1 };
    expect(readsPerCall([['alpha'], ['alpha'], ['beta', 'alpha']], limits)).toEqual([
      [1, false],
      [0, false],
      [0, false],
    ]);
  });

  it('keeps the marks of too-common phrases in the byte budget, phrase text charged, so many of them stay under the cap', () => {
    const words = VOCAB.filter((word) => matches(word) > 0).slice(0, 12);
    const mark = (word: string): number => 128 + ftsPhrase(word).length * 2;
    const limits = { bytes: 3 * Math.max(...words.map(mark)), work: 0 };
    expect(words).toHaveLength(12);
    const calls = [...words, ...words].map((word) => [word]);
    expect(readsPerCall(calls, limits)).toEqual(calls.map(() => [1, false]));
  });

  it('a query that cannot fit the work budget takes the whole-query sort and reads no phrase it cannot use, and a phrase read stays for the next call', () => {
    const limits = { bytes: WIDE * 16, work: Math.max(matches('gamma'), matches('delta')) };
    expect(matches('gamma') + matches('delta')).toBeGreaterThan(limits.work);
    expect(
      readsPerCall([['gamma', 'delta'], ['gamma', 'delta'], ['gamma', 'delta'], ['gamma'], ['delta']], limits),
    ).toEqual([
      [1, false],
      [0, false],
      [0, false],
      [0, false],
      [1, false],
    ]);
  });
});

describe('FTS phrase rows: one work budget per search', () => {
  const DOCSIZE_SQL = 'memories_fts_docsize';

  function collectGarbage(): void {
    setFlagsFromString('--expose-gc');
    // SAFETY: --expose-gc puts a gc() function on every new context's global.
    (runInNewContext('gc') as () => void)();
  }

  function work(db: DatabaseSyncLike, terms: readonly string[], count: number) {
    const slots = vi.spyOn(Map.prototype, 'set');
    const sorts = vi.spyOn(Array.prototype, 'sort');
    try {
      const { result, statements } = recordStatements(() => keptPhraseRows(db, terms, count));
      return {
        result,
        postings: countMatching(statements, POSTINGS_SQL),
        sizes: countMatching(statements, DOCSIZE_SQL),
        ranked: slots.mock.calls.length > 100,
        sorted: sorts.mock.calls.length > 0,
      };
    } finally {
      sorts.mockRestore();
      slots.mockRestore();
    }
  }

  it('keeps only the phrase scores a row has, so 999 absent terms add little heap', () => {
    const rows = Array.from({ length: 12_000 }, (_, i) => {
      const hits = i < 40 ? i + 1 : 1;
      return `${'anchor '.repeat(hits)}${'padding '.repeat(50 - hits)}`;
    });
    const db = ftsTable('', rows);
    const terms = ['anchor', ...Array.from({ length: 999 }, (_, i) => `absent${i}`)];
    expect(keptPhraseRows(db, terms, 30)).not.toBeNull();
    collectGarbage();
    const before = process.memoryUsage().heapUsed;
    const kept = keptPhraseRows(db, terms, 30);
    const grown = (process.memoryUsage().heapUsed - before) / (1024 * 1024);
    expect(kept).toEqual(sqlLowest(db, terms, 30).map(({ rowid, score }) => ({ rowid, score })));
    expect(grown).toBeLessThan(16);
  });

  it('ranks a warm query with more distinct terms than a call can take as arguments, as SQLite does', () => {
    const db = ftsTable(
      '',
      Array.from({ length: 50 }, (_, i) => `anchor word${i} ${'pad '.repeat(i % 5)}`),
    );
    const terms = ['anchor', ...Array.from({ length: 200_000 }, (_, i) => `absent${i}`)];
    expect(() => Math.max(...terms.map(() => 0))).toThrow(RangeError);
    expect(keptPhraseRows(db, ['anchor'], 1)).not.toBeNull();
    const kept = keptPhraseRows(db, terms, 30);
    expect(kept?.map((row) => row.rowid)).toEqual(sqlLowest(db, ['anchor'], 30).map((row) => row.rowid));
  });

  it('gives no rows for a request of zero rows, before any statement', () => {
    const db = ftsTable('', ['anchor', 'anchor two']);
    expect(keptPhraseRows(db, ['anchor'], 1)).not.toBeNull();
    const { result, statements } = recordStatements(() => keptPhraseRows(db, ['anchor'], 0));
    expect(result).toEqual([]);
    expect(statements).toEqual([]);
  });

  it('reads no new phrase when the kept phrases alone pass the budget', () => {
    const db = ftsTable('', [...Array.from({ length: 9_000 }, () => 'alpha beta'), 'zeta_q one']);
    keptPhraseRows(db, ['alpha'], 1);
    keptPhraseRows(db, ['beta'], 1);
    expect(work(db, ['alpha', 'beta', 'zeta_q'], 30)).toEqual({
      result: null,
      postings: 0,
      sizes: 0,
      ranked: false,
      sorted: false,
    });
  });

  it('ranks nothing when the kept rows and the rows asked for cannot fit the budget', () => {
    const db = ftsTable(
      '',
      Array.from({ length: 16_000 }, (_, i) => `alpha ${'pad '.repeat(i % 7)}`),
    );
    expect(work(db, ['alpha'], 1).postings).toBe(1);
    expect(work(db, ['alpha'], 600)).toEqual({ result: null, postings: 0, sizes: 0, ranked: false, sorted: false });
  });

  it('ranks, then falls back before reading row sizes, when the rows tied near the cut pass the budget', () => {
    const db = ftsTable(
      '',
      Array.from({ length: 7_800 }, () => 'alpha beta'),
    );
    keptPhraseRows(db, ['alpha'], 1);
    expect(work(db, ['alpha', 'beta'], 600)).toEqual({
      result: null,
      postings: 1,
      sizes: 0,
      ranked: true,
      sorted: false,
    });
  });

  it('remembers how many rows a cut-short phrase read found, so the same search reads it only once', () => {
    const db = ftsTable(
      '',
      Array.from({ length: 9_000 }, () => 'alpha beta'),
    );
    keptPhraseRows(db, ['alpha'], 1);
    expect(work(db, ['alpha', 'beta'], 600)).toEqual({
      result: null,
      postings: 1,
      sizes: 0,
      ranked: false,
      sorted: false,
    });
    expect(work(db, ['alpha', 'beta'], 600)).toEqual({
      result: null,
      postings: 0,
      sizes: 0,
      ranked: false,
      sorted: false,
    });
    expect(work(db, ['beta'], 1).postings).toBe(1);
    expect(work(db, ['alpha', 'beta'], 600)).toEqual({
      result: null,
      postings: 0,
      sizes: 0,
      ranked: false,
      sorted: false,
    });
  });

  it('on 15,000 matches of two terms, most tied, takes the whole-query sort with no posting read, size read or ranking', () => {
    const db = ftsTable(
      '',
      Array.from({ length: 15_000 }, (_, i) => (i < 250 ? 'alpha beta alpha beta' : 'alpha beta')),
    );
    keptPhraseRows(db, ['alpha'], 1);
    keptPhraseRows(db, ['beta'], 1);
    expect(work(db, ['alpha', 'beta'], 600)).toEqual({
      result: null,
      postings: 0,
      sizes: 0,
      ranked: false,
      sorted: false,
    });
  });
});
