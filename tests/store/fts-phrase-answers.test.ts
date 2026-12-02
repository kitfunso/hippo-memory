import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeHippoDb, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { listRecallEntries } from '../../src/store/sqlite/recall/search-rows.js';
import { countMatching, recordStatements } from '../_helpers/count-statements.js';
import { FILTERS, KEPT_TOP_SQL, POSTINGS_SQL, prompts, store } from '../_helpers/fts-phrase-fixture.js';
import { recallAgainstToday, seedRows } from '../_helpers/fts-recall.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';

describe("FTS top rows from each phrase's own bm25: answers", () => {
  let root: string;
  let db: DatabaseSyncLike;
  beforeEach(() => {
    root = makeRoot('fts-phrase-answers');
    db = openHippoDb(root);
    seedRows(db, store(20261201));
  });
  afterEach(() => {
    closeHippoDb(db);
    removeDir(root);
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
});
