import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { savedAt } from '../../src/base/memory/saved-day.js';
import { calculateStrength, PRODUCTION_STRENGTH } from '../../src/base/memory/strength.js';
import { heldTexts } from '../../src/base/util/same-text.js';
import { DAY_MS } from '../../src/base/util/time.js';
import { consolidate } from '../../src/index.js';
import { outcome, retrieve, sleepWholeStore } from '../../src/api/index.js';
import { deduplicateStore } from '../../src/domain/consolidate/dedupe.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { apiCtx } from '../_helpers/api-ctx.js';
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

  it('the best copy takes the bad mark of the other, and sleep makes no merge of the two', async () => {
    const root = makeRoot('dedupe-marked');
    const text = 'restart the queue worker with systemctl restart billing-queue';
    const [marked, plain] = [createMemory(text), createMemory(text, { tags: ['ops'] })];
    for (const copy of [marked, plain]) writeEntry(root, copy);
    await outcome(apiCtx(root), [marked.id], false);

    await sleepWholeStore(apiCtx(root), { noShare: true });

    expect(loadAllEntries(root, 'default').map((e) => [e.id, e.outcomeNegative])).toEqual([[plain.id, 1]]);
  });
});

describe('the copy that the duplicate pass keeps', () => {
  const text = 'the staging database runs on port 5433';
  it.each([
    ['a copy marked good beats a faint one marked wrong', { outcomeNegative: 1 }, { outcomePositive: 1 }],
    ['a current copy beats a stale one with more recalls', { confidence: 'stale', retrievalCount: 9 }, {}],
  ] as const)('%s', async (_name, first, second) => {
    const root = makeRoot('dedupe-kept');
    const [old, fresh] = [createMemory(text), createMemory(text, { tags: ['infra'] })];
    writeEntry(root, { ...old, ...first });
    writeEntry(root, { ...fresh, ...second });
    expect((await deduplicateStore(sqliteStore(root))).pairs).toMatchObject([{ kept: fresh.id, removed: old.id }]);
  });
});

describe('what the kept copy takes over', () => {
  const text = 'the invoice export writes its file to the shared finance drive';
  type Copy = Parameters<typeof createMemory>[1] & { outcomePositive?: number; outcomeNegative?: number };
  const twoCopies = (name: string, old: Copy, fresh: Copy) => {
    const root = makeRoot(name);
    const older = { ...createMemory(text, old), ...old, created: '2026-01-01T00:00:00.000Z' };
    const newer = { ...createMemory(text, fresh), ...fresh };
    for (const copy of [older, newer]) writeEntry(root, copy);
    return { root, older, newer };
  };
  const held = (root: string) =>
    loadAllEntries(root, 'default').map((e) => ({
      id: e.id,
      tags: [...e.tags].sort(),
      good: e.outcomePositive,
      bad: e.outcomeNegative,
    }));

  it('a note marked wrong and saved again as verified keeps the new tags and the bad mark', async () => {
    const { root, newer } = twoCopies(
      'take-verified',
      { outcomeNegative: 1 },
      { confidence: 'verified', tags: ['fixed'] },
    );
    await deduplicateStore(sqliteStore(root));
    expect(held(root)).toEqual([{ id: newer.id, tags: ['fixed'], good: 0, bad: 1 }]);
  });

  it('one copy holds both tags, and recall finds it by the tag that came over', async () => {
    const { root, older, newer } = twoCopies('take-tags', { tags: ['billing'] }, { tags: ['runbook'] });
    const { pairs } = await deduplicateStore(sqliteStore(root));
    const [kept] = held(root);
    expect(kept.tags).toEqual(['billing', 'runbook']);
    const cameOver = pairs[0].removed === older.id ? 'billing' : 'runbook';
    expect([older.id, newer.id]).toContain(kept.id);
    const found = await retrieve(apiCtx(root), { query: cameOver });
    expect(found.results.map((r) => r.id)).toEqual([kept.id]);
  });

  it.each([
    ['the higher good count, not the sum', { outcomePositive: 2 }, { outcomePositive: 1 }, 2, 0],
    ['a good mark on the deleted copy', { outcomePositive: 1, confidence: 'stale' }, {}, 1, 0],
    ['the higher bad count, not the sum', { outcomeNegative: 3, confidence: 'stale' }, { outcomeNegative: 1 }, 0, 3],
  ] as const)('%s', async (_name, old, fresh, good, bad) => {
    const { root } = twoCopies('take-marks', old, fresh);
    await deduplicateStore(sqliteStore(root));
    expect(held(root)).toMatchObject([{ good, bad }]);
  });

  it('a tag hippo set on one row stays behind, and an untrusted tag comes over', async () => {
    const { root, newer } = twoCopies(
      'take-own-tags',
      { confidence: 'stale', tags: ['invalidated', 'captured-note', 'extracted', 'untrusted-origin'] },
      {},
    );
    await deduplicateStore(sqliteStore(root));
    expect(held(root)).toMatchObject([{ id: newer.id, tags: ['untrusted-origin'] }]);
  });

  it('a pinned copy that stays gives nothing away', async () => {
    const { root } = twoCopies(
      'take-pinned',
      { pinned: true, confidence: 'stale', tags: ['billing'], outcomeNegative: 1 },
      {},
    );
    await deduplicateStore(sqliteStore(root));
    expect(
      held(root)
        .map((e) => [e.tags, e.bad])
        .sort(),
    ).toEqual([
      [[], 0],
      [['billing'], 1],
    ]);
  });

  it('a dry run writes nothing', async () => {
    const { root } = twoCopies('take-dry', { tags: ['billing'], outcomeNegative: 1 }, {});
    const before = held(root);
    await deduplicateStore(sqliteStore(root), { dryRun: true });
    expect(held(root)).toEqual(before);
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

it('a dry run counts the merges the real run writes', async () => {
  const root = makeRoot('dry-merge', { config: { replay: { count: 0 } } });
  for (const port of ['runs on port 5173', 'now runs on port 5200']) {
    writeEntry(root, createMemory(`The staging dev server ${port} for local work.`));
  }
  const counts = async (dryRun: boolean) => {
    const { merged, semanticCreated } = await consolidate(root, { dryRun });
    return [merged, semanticCreated];
  };
  expect(await counts(true)).toEqual([2, 1]);
  expect(await counts(false)).toEqual([2, 1]);
});

describe('a note said again in the same words', () => {
  interface Cases {
    repeats: { id: string; sayings: string[] }[];
    lookalikes: { id: string; a: string; b: string }[];
  }
  const fixture = new URL('../fixtures/said-twice-cases.json', import.meta.url);
  const { repeats, lookalikes }: Cases = JSON.parse(readFileSync(fixture, 'utf8'));
  const store = (name: string): string => makeRoot(name, { config: { replay: { count: 0 } } });
  const saidDaysAgo = (content: string, days: number, over: Partial<MemoryEntry> = {}): MemoryEntry => {
    const at = new Date(Date.now() - days * DAY_MS).toISOString();
    return { ...createMemory(content), created: at, lastRetrieved: at, validFrom: at, ...over };
  };
  const write = (root: string, ...rows: MemoryEntry[]): void => {
    for (const row of rows) writeEntry(root, row);
  };
  const sleep = async (root: string): Promise<MemoryEntry[]> => {
    await sleepWholeStore(apiCtx(root), { noShare: true });
    return loadAllEntries(root, 'default');
  };
  const sayAll = (root: string, sayings: readonly string[]): MemoryEntry[] => {
    const rows = sayings.map((text, i) => saidDaysAgo(text, (sayings.length - 1 - i) * 3));
    write(root, ...rows);
    return rows;
  };

  it.each(repeats)('$id stays once, stronger, with the first date', async ({ sayings }) => {
    const root = store('said-again');
    const said = sayAll(root, sayings);
    const [first, newest] = [said[0], said[said.length - 1]];

    const rows = await sleep(root);

    expect(rows).toHaveLength(1);
    expect(savedAt(rows[0])).toBe(first.created);
    expect(rows[0].retrievalCount).toBe(sayings.length - 1);
    expect(rows[0].halfLifeDays).toBe(newest.halfLifeDays + 2 * (sayings.length - 1));
    const now = new Date();
    expect(calculateStrength(rows[0], now, PRODUCTION_STRENGTH)).toBeGreaterThanOrEqual(
      calculateStrength(newest, now, PRODUCTION_STRENGTH),
    );
  });

  it.each(lookalikes)('$id keeps both look-alikes as they were', async ({ a, b }) => {
    const root = store('said-alike');
    const said = sayAll(root, [a, b]);

    const rows = await sleep(root);

    for (const row of said) {
      const held = rows.find((r) => r.id === row.id);
      expect(held?.retrievalCount).toBe(0);
      expect(held?.earliestAt ?? null).toBeNull();
      // Sleep's merge of near texts may shorten a source's half-life; it must never lengthen it.
      expect(held?.halfLifeDays).toBeLessThanOrEqual(row.halfLifeDays);
    }
  });

  it.each<[string, Partial<MemoryEntry>]>([
    ['an imported note', { source: 'import:notes' }],
    ['a captured note', { source: 'capture' }],
    ['a git lesson', { source: 'git-learn' }],
    ['a stale copy', { confidence: 'stale' }],
    ['an extracted fact', { tags: ['extracted'] }],
    ['untrusted text', { tags: ['untrusted-origin'] }],
  ])('%s gives no date and no gain', async (_name, over) => {
    for (const [oldOver, newOver] of [
      [over, {}],
      [{}, over],
    ]) {
      const root = store('said-not');
      const text = 'the nightly export runs before the ledger closes';
      const said = [saidDaysAgo(text, 3, oldOver), saidDaysAgo(text, 0, newOver)];
      write(root, ...said);

      const rows = await sleep(root);

      expect(rows).toHaveLength(1);
      expect(rows[0].earliestAt ?? null).toBeNull();
      expect(rows[0].retrievalCount).toBe(0);
      expect(rows[0].halfLifeDays).toBe(said.find((r) => r.id === rows[0].id)?.halfLifeDays);
    }
  });

  it('an older copy that recalls kept alive stays, and takes the date of its own saying and the newest saying as its anchor', async () => {
    const root = store('said-older-kept');
    const text = 'the warehouse sync reads from the replica';
    const older = saidDaysAgo(text, 3, { retrievalCount: 5, halfLifeDays: 200 });
    const newer = saidDaysAgo(text, 0);
    write(root, older, newer);

    await deduplicateStore(sqliteStore(root));

    const rows = loadAllEntries(root, 'default');
    expect(rows).toMatchObject([
      { id: older.id, retrievalCount: 6, halfLifeDays: newer.halfLifeDays + 2, lastRetrieved: newer.created },
    ]);
    expect(savedAt(rows[0])).toBe(older.created);
  });

  it.each([
    ['first', 100, 0],
    ['last', 0, 100],
  ])('an --error saying that came %s gives its weight to the note that stays', async (_when, error, plain) => {
    const root = store('said-as-error');
    const text = 'never push to the release branch on a friday';
    // The recall makes the plain copy the one that stays.
    const said = saidDaysAgo(text, plain, { retrievalCount: 1 });
    write(root, saidDaysAgo(text, error, { tags: ['error'], emotionalValence: 'negative' }), said);

    await deduplicateStore(sqliteStore(root));

    expect(loadAllEntries(root, 'default')).toMatchObject([
      { id: said.id, tags: ['error'], emotionalValence: 'negative', retrievalCount: 2 },
    ]);
  });

  it('the store holds the strength of the joined note', async () => {
    const root = store('said-long-ago');
    const text = 'the audit export needs the signed manifest';
    write(root, saidDaysAgo(text, 200), saidDaysAgo(text, 100));

    await deduplicateStore(sqliteStore(root));

    const [row] = loadAllEntries(root, 'default');
    expect(row.strength).toBeLessThan(1);
    expect(row.strength).toBeCloseTo(calculateStrength(row, new Date(), PRODUCTION_STRENGTH), 4);
  });

  it('a second sleep with no new saying adds nothing', async () => {
    const root = store('said-slept-twice');
    sayAll(root, repeats[0].sayings);
    const counted = (rows: MemoryEntry[]) =>
      rows.map((r) => [r.id, r.earliestAt, r.retrievalCount, r.halfLifeDays, r.lastRetrieved]);

    const once = counted(await sleep(root));

    expect(counted(await sleep(root))).toEqual(once);
  });
});
