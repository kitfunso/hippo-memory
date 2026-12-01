import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeHippoDb, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { keptPhraseRows, phrasesKeptOn } from '../../src/store/sqlite/recall/fts-phrase.js';
import { prompts, sqlLowest, store } from '../_helpers/fts-phrase-fixture.js';
import { seedRows } from '../_helpers/fts-recall.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';

describe("FTS top rows from each phrase's own bm25: scores", () => {
  let root: string;
  let db: DatabaseSyncLike;
  beforeEach(() => {
    root = makeRoot('fts-phrase-scores');
    db = openHippoDb(root);
    seedRows(db, store(20261201));
  });
  afterEach(() => {
    closeHippoDb(db);
    removeDir(root);
  });

  it('gives the rows and scores of the whole-query bm25 sort, in order, ties by rowid, on 220 distinct prompts', () => {
    expect(phrasesKeptOn(db)).toBe(false);
    expect(phrasesKeptOn(db)).toBe(true);
    for (const terms of prompts(7, 220)) {
      for (const count of [3, 30, 300]) {
        const sql = sqlLowest(db, terms, count).map(({ rowid, score }) => ({ rowid, score }));
        expect(keptPhraseRows(db, terms, count)).toEqual(sql);
      }
    }
  });
});
