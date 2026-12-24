import { describe, expect, it } from 'vitest';
import { Layer } from '../../src/base/memory/entry.js';
import { heldTexts } from '../../src/base/util/same-text.js';
import { DAY_MS } from '../../src/base/util/time.js';
import { consolidate } from '../../src/index.js';
import { deduplicateStore } from '../../src/domain/consolidate/dedupe.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { both, forAll, pick } from '../_helpers/property.js';

const textsHeld = (root: string): Set<string> =>
  new Set(
    loadAllEntries(root, 'default')
      .filter((e) => !e.supersededBy)
      .flatMap((e) => (e.source === 'consolidation' ? heldTexts(e) : [e.content])),
  );

describe('the duplicate pass and the people who wrote the notes', () => {
  it.each([
    ['two people wrote it', 'ann', 'ben', 2],
    ['one copy names no writer', 'ann', null, 2],
    ['one person wrote it twice', 'ann', 'ann', 1],
    ['no copy names a writer', null, null, 1],
  ])('%s: %s and %s leave %i', async (_name, first, second, left) => {
    const root = makeRoot('dedupe-owner');
    const text = 'the billing cron runs after the ledger import closes';
    writeEntry(root, createMemory(text, { owner: first, tags: ['ops'] }));
    writeEntry(root, createMemory(text, { owner: second, tags: ['ops', 'cron'] }));
    const { removed } = await deduplicateStore(sqliteStore(root));
    expect(removed).toBe(2 - left);
    expect(loadAllEntries(root, 'default')).toHaveLength(left);
  });
});

describe('sleep keeps both versions of a fact', () => {
  it('holds the old and the new value through merges, dedupes and fading, whichever version is longer', async () => {
    const subjects = both(
      pick(['staging api', 'billing worker', 'search index']),
      pick(['public', 'partner', 'internal']),
    );
    const values = both(pick([100, 250, 440]), pick([3000, 5173, 7700]));
    await forAll(0x8181, 2, both(subjects, values), async ([[service, audience], [oldValue, newValue]]) => {
      const root = makeRoot('keep-both');
      const start = Date.now();
      const versions = [
        [
          `The ${service} dev server runs on port ${oldValue} for local development work on every laptop.`,
          `The ${service} dev server now runs on port ${newValue}.`,
        ],
        [
          `The ${audience} API rate limit is ${oldValue} requests`,
          `The ${audience} API rate limit is ${newValue} requests`,
        ],
      ];
      for (const [old, current] of versions) {
        writeEntry(root, {
          ...createMemory(old, { layer: Layer.Episodic }),
          created: new Date(start - DAY_MS).toISOString(),
        });
        writeEntry(root, createMemory(current, { layer: Layer.Episodic }));
      }
      for (const day of [1, 600]) {
        await consolidate(root, { now: new Date(start + day * DAY_MS) });
        await deduplicateStore(sqliteStore(root));
      }
      const held = textsHeld(root);
      expect(versions.flat().filter((text) => !held.has(text))).toEqual([]);
    });
  });
});
