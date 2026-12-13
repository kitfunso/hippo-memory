import { describe, expect, it } from 'vitest';
import { keptPhraseRows } from '../../src/store/sqlite/recall/fts-phrase.js';
import { ftsTable, sqlLowest } from '../_helpers/fts-phrase-fixture.js';

describe('FTS phrase rows: one work budget per search', () => {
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
});
