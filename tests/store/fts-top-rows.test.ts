import { describe, expect, it } from 'vitest';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { FILTERS, prompts, store } from '../_helpers/fts-phrase-fixture.js';
import { recallAgainstToday, seedRows, type SeededRow } from '../_helpers/fts-recall.js';
import { makeRoot } from '../_helpers/make-root.js';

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
});
