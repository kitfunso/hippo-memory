import { describe, expect, it } from 'vitest';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { forAll, just, oneOf, str } from '../_helpers/property.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { writeEntry, sessionDb, sqliteStore } = sessionPerTest();

const LINKS = oneOf([just(null), str(' ab', 0, 3)]);

interface LinkRow {
  readonly superseded_by: string | null;
}

describe('the superseded link a write stores', () => {
  it('is none for an empty link, the text itself for any other, and a memory is live exactly when it is none', async () => {
    const home = makeRoot('blank-link-property');
    let written = 0;
    await forAll(0x1186, 60, LINKS, async (link) => {
      const entry = { ...createMemory(`link property ${written++}-${String(link)}`), supersededBy: link };
      writeEntry(home, entry);
      // SAFETY: the SELECT names the one column read.
      const stored = sessionDb(home).prepare('SELECT superseded_by FROM memories WHERE id = ?').get(entry.id) as
        | LinkRow
        | undefined;
      const expected = link === '' ? null : link;
      expect(stored?.superseded_by).toBe(expected);
      const listed = await sqliteStore(home).entriesWhere({ tenantId: 'default', live: true }, { limit: 500 });
      expect(listed.entries.some((e) => e.id === entry.id)).toBe(expected === null);
    });
  });
});
