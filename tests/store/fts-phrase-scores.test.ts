import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { closeHippoDb, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { ftsPhrase, keptPhraseRows, phrasesKeptOn } from '../../src/store/sqlite/recall/fts-phrase.js';
import { ftsTable, POSTINGS_SQL, prompts, sqlLowest, store } from '../_helpers/fts-phrase-fixture.js';
import { seedRows } from '../_helpers/fts-recall.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';

// SAFETY: node:sqlite has no bundled types; `all` takes SQL params and returns the rows.
const { StatementSync } = createRequire(import.meta.url)('node:sqlite') as {
  StatementSync: { prototype: { sourceSQL: string; all(...params: unknown[]): unknown[] } };
};

const TIED = 'alpha cache_key beta';

interface DocSize {
  readonly blob: string;
  readonly total: number;
}

interface TiedGroup {
  readonly rowids: number[];
  readonly start: number;
}

describe("FTS top rows from each phrase's own bm25: scores", () => {
  let root: string;
  let db: DatabaseSyncLike;
  beforeEach(() => {
    root = makeRoot('fts-phrase-scores');
    db = openHippoDb(root);
    seedRows(db, store(20261201));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    closeHippoDb(db);
    removeDir(root);
  });

  function phraseScores(terms: readonly string[], rowid: number): number[] {
    return terms.map((term) => {
      // SAFETY: the SELECT names the one key of the row.
      const row = db
        .prepare(`SELECT rank AS s FROM memories_fts WHERE memories_fts MATCH ? AND rank MATCH 'bm25()' AND rowid = ?`)
        .get(ftsPhrase(term), rowid) as { s: number } | undefined;
      return row?.s ?? 0;
    });
  }

  function sizes(rowid: number): DocSize {
    // SAFETY: the SELECT names the one key of the row; sz is the FTS5 docsize blob of varints.
    const { sz } = db.prepare('SELECT sz FROM memories_fts_docsize WHERE id = ?').get(rowid) as { sz: Uint8Array };
    let total = 0;
    let value = 0;
    for (const byte of sz) {
      value = value * 128 + (byte & 0x7f);
      if (byte < 0x80) {
        total += value;
        value = 0;
      }
    }
    return { blob: Buffer.from(sz).toString('hex'), total } satisfies DocSize;
  }

  function hasNearTie(terms: readonly string[], count: number): boolean {
    const room = (score: number): number => terms.length * 2 * Number.EPSILON * Math.abs(score);
    const all = sqlLowest(db, terms, 100_000);
    const cutoff = all.length < count ? Infinity : all[count - 1]!.score;
    const rows = all.filter((row) => row.score <= cutoff + 2 * room(cutoff));
    return rows.slice(1).some((b, i) => {
      const a = rows[i]!;
      if (b.score - a.score > room(a.score) + room(b.score)) return false;
      const left = phraseScores(terms, a.rowid);
      const right = phraseScores(terms, b.rowid);
      return left.some((score, k) => !Object.is(score, right[k])) || sizes(a.rowid).total !== sizes(b.rowid).total;
    });
  }

  function nextLower(score: number, steps: number): number {
    return score - Math.abs(score) * steps * Number.EPSILON;
  }

  function plant(changes: ReadonlyMap<string, (rowid: number, score: number) => number>): void {
    const all = StatementSync.prototype.all;
    vi.spyOn(StatementSync.prototype, 'all').mockImplementation(function (this: { sourceSQL: string }, ...params) {
      const rows = all.apply(this, params);
      const change = this.sourceSQL.includes(POSTINGS_SQL) ? changes.get(String(params[0])) : undefined;
      if (change === undefined) return rows;
      // SAFETY: the postings SELECT names r and s for each row.
      return (rows as Array<{ r: number; s: number }>).map((row) => ({ r: row.r, s: change(row.r, row.s) }));
    });
  }

  function tiedGroup(terms: readonly string[]): TiedGroup {
    // SAFETY: the SELECT names the one key of each row.
    const tied = db.prepare('SELECT rowid AS r FROM memories_fts WHERE content = ? ORDER BY rowid').all(TIED) as Array<{
      r: number;
    }>;
    const start = sqlLowest(db, terms, 1000).findIndex((row) => row.rowid === tied[0]!.r);
    expect(tied.length).toBeGreaterThan(30);
    expect(start).toBeGreaterThanOrEqual(0);
    return { rowids: tied.map((row) => row.r), start } satisfies TiedGroup;
  }

  it('gives the rows and scores of the whole-query bm25 sort, in order, ties by rowid, on 220 distinct prompts, and gives way only at a near tie', () => {
    expect(phrasesKeptOn(db)).toBe(false);
    expect(phrasesKeptOn(db)).toBe(true);
    let kept = 0;
    for (const terms of prompts(7, 220)) {
      for (const count of [3, 30, 300]) {
        const sql = sqlLowest(db, terms, count).map(({ rowid, score }) => ({ rowid, score }));
        const rows = keptPhraseRows(db, terms, count);
        if (rows === null) {
          expect(hasNearTie(terms, count)).toBe(true);
          continue;
        }
        kept += 1;
        expect(rows).toEqual(sql);
      }
    }
    expect(kept).toBeGreaterThan(600);
  });

  it('gives way to the whole-query sort when a kept phrase score moves a few ulps, at the cut and inside the top rows', () => {
    const terms = ['alpha', 'cache_key', 'beta'];
    const group = tiedGroup(terms);
    const moved = group.rowids.at(-1)!;
    plant(new Map([[ftsPhrase('beta'), (rowid, score) => (rowid === moved ? nextLower(score, 8) : score)]]));
    expect(phrasesKeptOn(db)).toBe(false);
    for (const count of [group.start + 1, group.start + 5, 300]) {
      expect(keptPhraseRows(db, terms, count)).toBeNull();
    }
  });

  it('takes two rows with the same phrase scores and the same total size as a tie, however the size splits across columns', () => {
    seedRows(db, [
      { content: 'zeta_q one', tags: ['two'] },
      { content: 'zeta_q one two' },
      { content: 'zeta_q one', tags: ['two'] },
    ]);
    const terms = ['zeta_q'];
    const rows = sqlLowest(db, terms, 10);
    const [a, b] = rows.map((row) => sizes(row.rowid));
    expect(rows).toHaveLength(3);
    expect(a!.total).toBe(b!.total);
    expect(new Set(rows.map((row) => sizes(row.rowid).blob)).size).toBe(2);
    expect(phrasesKeptOn(db)).toBe(false);
    expect(keptPhraseRows(db, terms, 2)).toEqual(rows.slice(0, 2).map(({ rowid, score }) => ({ rowid, score })));
  });

  it('does not take equal phrase scores as a tie when the two rows differ in size, so their BM25 inputs differ', () => {
    const terms = ['alpha', 'beta'];
    const whole = sqlLowest(db, terms, 1000);
    const best = whole[0]!.rowid;
    const bestScores = phraseScores(terms, best);
    const zeros = (scores: readonly number[]): string => scores.map((score) => (score === 0 ? 0 : 1)).join('');
    const other = whole
      .slice(5)
      .map((row) => row.rowid)
      .find(
        (rowid) => zeros(phraseScores(terms, rowid)) === zeros(bestScores) && sizes(rowid).total !== sizes(best).total,
      );
    expect(other).toBeDefined();
    plant(
      new Map(terms.map((term, k) => [ftsPhrase(term), (rowid, score) => (rowid === other ? bestScores[k]! : score)])),
    );
    expect(phrasesKeptOn(db)).toBe(false);
    expect(keptPhraseRows(db, terms, 300)).toBeNull();
  });

  it('checks every row within reach of the cut, past the first row left out', () => {
    const terms = ['alpha', 'cache_key', 'beta'];
    const group = tiedGroup(terms);
    const cutoff = sqlLowest(db, terms, group.start + 1).at(-1)!.score;
    const late = sqlLowest(db, terms, 1000)
      .map((row) => row.rowid)
      .find((rowid) => {
        const [alpha, cacheKey] = phraseScores(terms, rowid);
        return alpha === 0 && cacheKey === 0;
      });
    expect(late).toBeDefined();
    plant(
      new Map([
        [
          ftsPhrase('beta'),
          (rowid, score) => (rowid === late ? cutoff + Math.abs(cutoff) * 4 * Number.EPSILON : score),
        ],
      ]),
    );
    expect(phrasesKeptOn(db)).toBe(false);
    expect(keptPhraseRows(db, terms, group.start + 1)).toBeNull();
  });

  it('reads each posting list once per search, also when many top rows tie', () => {
    const terms = ['alpha', 'cache_key', 'beta'];
    tiedGroup(terms);
    expect(phrasesKeptOn(db)).toBe(false);
    expect(keptPhraseRows(db, terms, 300)).not.toBeNull();
    const scans = vi.spyOn(Float64Array.prototype, 'indexOf');
    expect(keptPhraseRows(db, terms, 300)).not.toBeNull();
    expect(scans).not.toHaveBeenCalled();
  });

  it('takes the whole-query sort, and never throws, when the index keeps no row sizes (columnsize=0) and two rows tie', () => {
    const bare = ftsTable(', columnsize=0', ['anchor', 'anchor', 'other']);
    expect(sqlLowest(bare, ['anchor'], 1)).toHaveLength(1);
    expect(phrasesKeptOn(bare)).toBe(true);
    expect(keptPhraseRows(bare, ['anchor'], 1)).toBeNull();
  });
});
