import { describe, expect, it } from 'vitest';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { listRecallEntries } from '../../src/store/sqlite/recall/search-rows.js';
import { seedRows } from '../_helpers/fts-recall.js';
import { makeRoot } from '../_helpers/make-root.js';
import { both, forAll, int, pick } from '../_helpers/property.js';

const LETTERS = 'abcdefgh';

const SPOTS = [
  { term: (c: string) => `${c}_`, near: (c: string, d: string) => `${c}${d}` },
  { term: (c: string) => `_${c}`, near: (c: string, d: string) => `${d}${c}` },
  { term: () => '__', near: (c: string, d: string) => `${c}${d}` },
];

describe('recall search terms', () => {
  it('a short search term with an underscore matches only the rows that hold it as written', async () => {
    const db = openHippoDb(makeRoot('like-escape'));
    let run = 0;
    try {
      await forAll(
        129,
        10,
        both(both(pick(SPOTS), int(0, 6)), both(int(1, 3), int(1, 3))),
        ([[spot, at], [hits, misses]]) => {
          const [c, d] = [LETTERS.charAt(at), LETTERS.charAt(at + 1)];
          const term = spot.term(c);
          const tenant = `like-${run++}`;
          seedRows(db, [
            ...Array.from({ length: hits }, () => ({ content: `zz${term}zz`, tenant })),
            ...Array.from({ length: misses }, () => ({ content: `zz${spot.near(c, d)}zz`, tenant })),
          ]);
          const found = listRecallEntries(db, term, { tenantId: tenant }).map((entry) => entry.content);
          expect(
            found.length === hits && found.every((content) => content.includes(term))
              ? 'only literal matches'
              : 'a wildcard matched',
          ).toBe('only literal matches');
        },
      );
    } finally {
      closeHippoDb(db);
    }
  });
});
