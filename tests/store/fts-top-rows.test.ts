import { describe, expect, it } from 'vitest';
import { sleepWholeStore } from '../../src/api/index.js';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import { closeHippoDb, openHippoDb, setMeta } from '../../src/db/index.js';
import { mergeFtsIndex } from '../../src/db/fts-index.js';
import { WRITE_BUDGET } from '../../src/base/util/write-budget.js';
import { FILTERS, prompts, store } from '../_helpers/fts-phrase-fixture.js';
import { byLength, recallAgainstToday, seedRows, type SeededRow } from '../_helpers/fts-recall.js';
import { makeRoot } from '../_helpers/make-root.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

interface Answered {
  top: number;
  fallback: number;
}

function onStore(rows: readonly SeededRow[], check: (db: DatabaseSyncLike) => void): void {
  const db = openHippoDb(makeRoot('fts-top-rows'));
  try {
    seedRows(db, rows);
    check(db);
  } finally {
    closeHippoDb(db);
  }
}

function expectTodaysIds(
  db: DatabaseSyncLike,
  terms: readonly string[],
  limit: number,
  answered: Answered,
  filter: { tenant: string; scope: string | undefined } = { tenant: 'default', scope: undefined },
): void {
  for (const inTransaction of [true, false]) {
    if (inTransaction) db.exec('BEGIN');
    const run = recallAgainstToday(db, terms, limit, filter.scope, filter.tenant);
    if (inTransaction) db.exec('COMMIT');
    expect(run.ids, `${terms.join(' ')} ${filter.tenant} ${filter.scope} ${limit}`).toEqual(run.expected);
    answered[run.fellBack ? 'fallback' : 'top'] += 1;
  }
}

describe('FTS top rows', () => {
  it('return the ids, in order, of the query that ranks every match', () => {
    const answered = { top: 0, fallback: 0 };
    onStore(store(7), (db) => {
      for (const terms of prompts(11, 24)) {
        for (const filter of FILTERS) {
          for (const limit of [3, 20]) expectTodaysIds(db, terms, limit, answered, filter);
        }
      }
    });
    expect(answered.top).toBeGreaterThan(0);
  });

  it('read every match when the tied rank runs past the cut', () => {
    const answered = { top: 0, fallback: 0 };
    const tied = Array.from({ length: 30 }, (_, i) => ({ content: `zeta tied ${String(30 - i).padStart(2, '0')}` }));
    onStore(tied, (db) => {
      for (const limit of [3, 5]) expectTodaysIds(db, ['zeta'], limit, answered);
    });
    expect(answered.fallback).toBeGreaterThan(0);
  });

  it('read 3 x limit rows when 1.5 x limit cannot prove the answer, and start there next time', () => {
    const filtered = byLength('kappa', 20).map((row, i) => ({
      ...row,
      tenant: i < 4 || i === 5 ? 'other' : 'default',
    }));
    const tied = Array.from({ length: 8 }, (_, i) => ({ content: `kappa tied ${i}` }));
    for (const rows of [filtered, tied]) {
      onStore(rows, (db) => {
        const runs = [0, 1].map(() => recallAgainstToday(db, ['kappa'], 4));
        for (const run of runs) expect(run.ids).toEqual(run.expected);
        expect(runs.map((run) => [run.topRuns, run.fellBack])).toEqual([
          [2, false],
          [1, false],
        ]);
      });
    }
  });

  it('spend one phrase work budget across the 1.5 x and 3 x limit reads of a search', () => {
    const tied = Array.from({ length: 4000 }, (_, i) => ({ content: `kappa tied ${i}` }));
    onStore(tied, (db) => {
      recallAgainstToday(db, ['kappa'], 4, undefined, 'other');
      const run = recallAgainstToday(db, ['kappa'], 4);
      expect(run.ids).toEqual(run.expected);
      expect(run.docSizeReads).toBe(1);
    });
  });
});

describe('sleep', () => {
  const { writeEntry, apiCtx, sessionDb } = sessionPerTest();

  it('merges the search index into one b-tree, and recall still answers as the full ranking', async () => {
    const home = makeRoot('fts-merge-sleep');
    for (const content of ['kappa alpha', 'kappa beta', 'lambda kappa gamma']) writeEntry(home, createMemory(content));
    const db = sessionDb(home);
    const segments = (): number => {
      // SAFETY: count() answers one row.
      const row = db.prepare('SELECT count(DISTINCT segid) AS n FROM memories_fts_idx').get() as { n: number };
      return row.n;
    };
    expect(segments()).toBeGreaterThan(1);
    await sleepWholeStore(apiCtx(home, 'default', { subject: 'test', role: 'admin' }), { noShare: true });
    expect(segments()).toBe(1);
    const run = recallAgainstToday(db, ['kappa'], 2);
    expect(run.ids).toEqual(run.expected);
  });

  it('leaves the search index alone on a store that runs without FTS5', async () => {
    const db = openHippoDb(makeRoot('fts-merge-without-fts'));
    try {
      setMeta(db, 'fts5_available', '0');
      db.exec('DROP TABLE memories_fts');
      expect(await mergeFtsIndex(db, WRITE_BUDGET)).toBe(0);
    } finally {
      closeHippoDb(db);
    }
  });
});
