import { describe, expect, it } from 'vitest';
import { Layer } from '../../src/base/memory/entry.js';
import { heldTexts, mergedHeader, mergedText } from '../../src/base/util/same-text.js';
import { DAY_MS } from '../../src/base/util/time.js';
import { FILE_MARKS } from '../../src/base/util/trust-tags.js';
import { consolidate } from '../../src/index.js';
import { forget, outcome, retrieve, sleepWholeStore } from '../../src/api/index.js';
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

it('a verified copy beats a stronger observed one', async () => {
  const root = makeRoot('dedupe-verified');
  const text = 'the staging database runs on port 5433';
  const yours = { ...createMemory(text), strength: 0.4 };
  const agent = createMemory(text, { confidence: 'observed' });
  for (const copy of [agent, yours]) writeEntry(root, copy);
  expect((await deduplicateStore(sqliteStore(root))).pairs).toMatchObject([{ kept: yours.id, removed: agent.id }]);
});

it('the duplicate pass keeps your observed copy over a verified one from a file', async () => {
  const root = makeRoot('dedupe-file');
  const text = 'the staging database runs on port 5433';
  const file = createMemory(text, { tags: [...FILE_MARKS] });
  const yours = createMemory(text, { confidence: 'observed' });
  for (const copy of [file, yours]) writeEntry(root, copy);
  expect((await deduplicateStore(sqliteStore(root))).pairs).toMatchObject([{ kept: yours.id, removed: file.id }]);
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

const USER_AND_AGENT = [
  {
    query: 'Cobalt bank record ending',
    user: 'The Cobalt bank batch processor needs every record to end with a tilde (~).',
    agent: 'The Cobalt bank batch processor needs every record to end with CR LF.',
  },
  {
    query: 'Osprey billing gateway tenant header',
    user: 'Calls to the Osprey billing gateway carry the tenant id in the request header X-Org-Ref.',
    agent: 'Calls to the Osprey billing gateway carry the tenant id in the request header X-Tenant-Key.',
  },
  {
    query: 'Comfrey allotment plot size',
    user: 'The Comfrey allotment service stores a plot size in square metres.',
    agent: 'The Comfrey allotment service stores a plot size in square rods (one rod is 25 square metres).',
  },
] as const;

/** One note per text, saved a minute apart in the order given. */
function saveNotes(root: string, ...notes: ReadonlyArray<readonly [string, 'verified' | 'observed']>) {
  return notes.map(([text, confidence], i) => {
    const entry = {
      ...createMemory(text, { confidence }),
      created: new Date(Date.now() - (notes.length - i) * 60_000).toISOString(),
    };
    writeEntry(root, entry);
    return entry;
  });
}

const joinedRows = (root: string) =>
  loadAllEntries(root, 'default').filter((e) => e.source === 'consolidation' && !e.supersededBy);
const sleep = (root: string) => sleepWholeStore(apiCtx(root), { noShare: true });

describe('sleep never joins a verified note with one that is not', () => {
  it.each(USER_AND_AGENT.flatMap((pair) => [true, false].map((userFirst) => ({ ...pair, userFirst }))))(
    '$query, user first: $userFirst',
    async ({ query, user, agent, userFirst }) => {
      const root = makeRoot('user-apart');
      const mine = [user, 'verified'] as const;
      const theirs = [agent, 'observed'] as const;
      const saved = saveNotes(root, ...(userFirst ? [mine, theirs] : [theirs, mine]));

      await sleep(root);

      expect(joinedRows(root)).toEqual([]);
      const live = loadAllEntries(root, 'default').filter((e) => !e.supersededBy);
      expect(live.map((e) => [e.content, e.confidence]).sort()).toEqual([mine, theirs].map((n) => [...n]).sort());
      const found = await retrieve(apiCtx(root), { query });
      expect(found.results.map((r) => r.id).sort()).toEqual(saved.map((e) => e.id).sort());
    },
  );

  it('an agent copy of the user note does not carry it into a join, in either save order', async () => {
    const [{ user, agent }] = USER_AND_AGENT;
    const mine = [user, 'verified'] as const;
    const copy = [user, 'observed'] as const;
    for (const order of [
      [mine, copy],
      [copy, mine],
    ]) {
      const root = makeRoot('user-apart-copy');
      saveNotes(root, ...order, [agent, 'observed']);

      await sleep(root);

      expect(joinedRows(root)).toEqual([]);
      const live = loadAllEntries(root, 'default').map((e) => [e.content, e.confidence]);
      expect(live.sort()).toEqual(
        [
          [agent, 'observed'],
          [user, 'verified'],
        ].sort(),
      );
    }
  });

  it.each([
    ['one project', { originProject: '' }, { originProject: 'shop' }],
    ['a team scope', { scope: null }, { scope: 'team:private:billing' }],
  ] as const)('an open note keeps an agent copy of it in %s out of a join', async (_where, open, narrow) => {
    const root = makeRoot('user-apart-everywhere');
    const [{ user, agent }] = USER_AND_AGENT;
    const saved = saveNotes(root, [user, 'verified'], [user, 'observed'], [agent, 'observed']);
    for (const [i, e] of saved.entries()) writeEntry(root, { ...e, ...(i === 0 ? open : narrow) });

    await sleep(root);

    expect(joinedRows(root)).toEqual([]);
  });

  it.each([
    ['a file', FILE_MARKS],
    ['an old Slack import', ['source:slack']],
  ])('a verified note from %s joins others of its kind and never yours', async (_from, tags) => {
    const root = makeRoot('user-apart-file');
    const line = 'The Cobalt bank batch processor needs every record to end with';
    const files = [`${line} a pipe.`, `${line} a semicolon.`].map((text) => createMemory(text, { tags: [...tags] }));
    for (const file of files) writeEntry(root, file);
    saveNotes(root, [`${line} a tilde.`, 'verified']);

    await sleep(root);

    expect(joinedRows(root).map((e) => [...e.parents].sort())).toEqual([files.map((e) => e.id).sort()]);
  });

  it('a replaced note no longer keeps an agent copy of its text out of a join', async () => {
    const root = makeRoot('user-apart-replaced');
    const [{ user, agent }] = USER_AND_AGENT;
    const [old, ...seen] = saveNotes(root, [user, 'verified'], [user, 'observed'], [agent, 'observed']);
    writeEntry(root, { ...old, supersededBy: seen[1].id });

    await sleep(root);

    expect(joinedRows(root).map((e) => [...e.parents].sort())).toEqual([seen.map((e) => e.id).sort()]);
  });

  it('two observed notes join and the verified note beside them stands alone', async () => {
    const root = makeRoot('user-apart-three');
    const line = 'The Cobalt bank batch processor needs every record to end with';
    const [user, ...seen] = saveNotes(
      root,
      [`${line} a tilde.`, 'verified'],
      [`${line} a pipe.`, 'observed'],
      [`${line} a semicolon.`, 'observed'],
    );

    await sleep(root);

    expect(joinedRows(root).map((e) => [...e.parents].sort())).toEqual([seen.map((e) => e.id).sort()]);
    const [kept] = loadAllEntries(root, 'default').filter((e) => e.id === user.id);
    expect([kept.content, kept.confidence]).toEqual([user.content, 'verified']);
    // A merge halves the half-life of what it consumed.
    expect(kept.halfLifeDays).toBeGreaterThanOrEqual(user.halfLifeDays);
  });

  it('a mixed join from an older sleep is taken back by forget and not made again', async () => {
    const root = makeRoot('user-apart-forget');
    const [{ user, agent }] = USER_AND_AGENT;
    const saved = saveNotes(root, [user, 'verified'], [agent, 'observed']);
    const joined = createMemory(mergedText(mergedHeader(2), [agent, user]), {
      layer: Layer.Semantic,
      source: 'consolidation',
      confidence: 'inferred',
    });
    writeEntry(root, { ...joined, parents: saved.map((e) => e.id) });
    const live = () =>
      loadAllEntries(root, 'default')
        .map((e) => [e.content, e.confidence])
        .sort();
    const both = [
      [agent, 'observed'],
      [user, 'verified'],
    ].sort();

    await forget(apiCtx(root), joined.id);
    expect(live()).toEqual(both);
    await sleep(root);

    expect(joinedRows(root)).toEqual([]);
    expect(live()).toEqual(both);
  });

  it.each(['verified', 'observed'] as const)('two %s notes that say nearly the same are still joined', async (kind) => {
    const root = makeRoot('same-kind');
    const texts = [
      'The Comfrey allotment service stores a plot size in square metres.',
      'The Comfrey allotment service stores every plot size in square metres.',
    ];
    const saved = saveNotes(root, [texts[0], kind], [texts[1], kind]);

    await sleep(root);

    const joined = joinedRows(root);
    expect(joined.map((e) => [...e.parents].sort())).toEqual([saved.map((e) => e.id).sort()]);
    expect(heldTexts(joined[0]).sort()).toEqual([...texts].sort());
  });
});
