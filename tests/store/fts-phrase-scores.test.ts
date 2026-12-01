import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { closeHippoDb, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { ftsPhrase, keptPhraseRows, phrasesKeptOn } from '../../src/store/sqlite/recall/fts-phrase.js';
import { POSTINGS_SQL, prompts, sqlLowest, store } from '../_helpers/fts-phrase-fixture.js';
import { seedRows } from '../_helpers/fts-recall.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';

// SAFETY: node:sqlite has no bundled types; `all` takes SQL params and returns the rows.
const { StatementSync } = createRequire(import.meta.url)('node:sqlite') as {
  StatementSync: { prototype: { sourceSQL: string; all(...params: unknown[]): unknown[] } };
};

const TIED = 'alpha cache_key beta';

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

  function hasNearTie(terms: readonly string[], count: number): boolean {
    const rows = sqlLowest(db, terms, count + 1);
    const room = (score: number): number => terms.length * 2 * Number.EPSILON * Math.abs(score);
    return rows.slice(1).some((b, i) => {
      const a = rows[i]!;
      if (b.score - a.score > room(a.score) + room(b.score)) return false;
      const left = phraseScores(terms, a.rowid);
      const right = phraseScores(terms, b.rowid);
      return left.some((score, k) => !Object.is(score, right[k]));
    });
  }

  function nextLower(score: number, steps: number): number {
    return score - Math.abs(score) * steps * Number.EPSILON;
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
    // SAFETY: the SELECT names the one key of each row.
    const tied = db.prepare('SELECT rowid AS r FROM memories_fts WHERE content = ? ORDER BY rowid').all(TIED) as Array<{
      r: number;
    }>;
    const moved = tied.at(-1)!.r;
    const whole = sqlLowest(db, terms, 1000);
    const groupStart = whole.findIndex((row) => row.rowid === tied[0]!.r);
    expect(tied.length).toBeGreaterThan(30);
    expect(groupStart).toBeGreaterThanOrEqual(0);
    const all = StatementSync.prototype.all;
    vi.spyOn(StatementSync.prototype, 'all').mockImplementation(function (this: { sourceSQL: string }, ...params) {
      const rows = all.apply(this, params);
      if (!this.sourceSQL.includes(POSTINGS_SQL) || params[0] !== ftsPhrase('beta')) return rows;
      // SAFETY: the postings SELECT names r and s for each row.
      return (rows as Array<{ r: number; s: number }>).map((row) =>
        row.r === moved ? { r: row.r, s: nextLower(row.s, 8) } : row,
      );
    });
    expect(phrasesKeptOn(db)).toBe(false);
    for (const count of [groupStart + 1, groupStart + 5, 300]) {
      expect(keptPhraseRows(db, terms, count)).toBeNull();
    }
  });
});
