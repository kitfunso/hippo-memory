/**
 * Acceptance test for docs/plans/2026-07-09-recall-determinism.md T2/T3:
 * "two fresh identical ingests (different store paths) produce identical
 * top-K recall content sequences." This FAILED on master before T2 (SQLite
 * scan order / crypto.randomUUID() ids decided unbroken score ties; see the
 * plan's "Root cause" section for the empirical probe).
 *
 * Provider-agnostic on purpose: that test saves no embedding index for either
 * store, so `loadEmbeddingIndex` returns `{}` and hybridSearch's
 * `entries.some((e) => (idx[e.id]?.length ?? 0) > 0)` gate keeps
 * `useEmbeddings` false regardless of whether @xenova/transformers happens
 * to be installed in the test environment: its every assertion exercises
 * the BM25-only path and, specifically, src/base/rank/compare.ts's tiebreak. The
 * embedding-text-contamination fix (T1, src/store/embeddings/index.ts) is unit-tested
 * separately; LoCoMo smoke is the cross-fix integration evidence (plan
 * verify-stage item 4).
 *
 * Real SQLite stores in temp dirs, no mocks (project convention).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { resolveEmbeddingProvider } from '../../src/infra/embedding-provider.js';
import { writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { hybridSearch } from '../../src/entry/folder-search.js';
import { searchBothHybrid } from '../../src/domain/sharing/search-both.js';
import { embedAll } from '../../src/domain/search/embed-memories.js';
import { localIndex } from '../_helpers/cli-stores.js';
import { startHashedEmbeddings } from '../_helpers/hashed-embedding-server.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { sharingStores } from '../_helpers/sharing-stores.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries, writeEntriesTogether } from '../_helpers/root-forms.js';
import { ALL_TENANTS } from '../../src/base/util/tenant.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { arr, both, forAll, int, map, pick } from '../_helpers/property.js';
import { RECALL_RECORDING } from '../../src/api/recall/finish.js';
import { rankCtxOf, rankRecall, type RankRecallOptions } from '../../src/api/recall/pipeline.js';
import { BUDGET_RANKED } from '../../src/api/recall/profiles.js';
import { retrieve } from '../../src/api/recall/recall.js';
import type { EmbeddingProvider } from '../../src/base/ports/embedder.js';
import { DEFAULT_PHYSICS_CONFIG } from '../../src/base/rank/physics-config.js';

const { apiCtx, writeEntry } = sessionPerTest();

// Fixed clock: pins calculateStrength/recencyBoost so two stores produce
// byte-identical composite scores for byte-identical content — otherwise
// two writes a few real-clock ms apart would introduce a genuine (not
// artifact) score delta and mask what this test exists to catch.
const NOW = new Date('2026-01-15T00:00:00.000Z');

// Content set, inserted in this exact order into BOTH stores:
//   [0] never matches the probe query -> must be excluded from results.
//   [1]..[4] SAME token multiset (anagrams of each other) AND the same
//           pinned timestamp -> identical BM25, strength, and recency, so
//           their composite scores tie EXACTLY. This is the tie the T2
//           comparator must break identically across stores, by content
//           ascending. A GROUP of four (not a pair) so that unmodified
//           master — where the tie falls to random per-store ids — passes
//           the lexicographic-order assertion only with ~1/4! luck per run
//           rather than 1/2 (master is nondeterministic here, so
//           red-on-master is necessarily probabilistic; four items make it
//           overwhelmingly red).
//   [5] matches the probe query but is much longer -> different (lower)
//       BM25 score, giving a non-tied anchor in the ranking.
const CONTENTS = [
  'orbit nebula quasar pulsar filler content wholly unrelated to the probe',
  'zzyzx wombat jackal ocelot signalword',
  'wombat jackal zzyzx ocelot signalword',
  'jackal zzyzx wombat ocelot signalword',
  'ocelot jackal wombat zzyzx signalword',
  'signalword appears here too but this particular document is padded with a great many additional filler words so its length differs substantially from the short tie group above',
];

// The tie group [1..4] in content-ascending order (what compareEntryIdentity
// must produce in BOTH stores regardless of ids):
const TIE_GROUP_SORTED = [CONTENTS[3], CONTENTS[4], CONTENTS[2], CONTENTS[1]].sort();

const QUERY = 'signalword';

/** Per-row timestamp offsets. The anagram tie GROUP [1..4] MUST share the
 *  exact same timestamp: `created`/`last_retrieved` feed calculateStrength and
 *  recencyBoost, so even a 1-second offset makes their composite scores
 *  differ at the ~1e-8 scale — no longer an exact tie, and the stable sort
 *  resolves them by score without ever consulting the comparator. (Review
 *  finding: an earlier version of this fixture used NOW + i*1000 for every
 *  row and PASSED on unmodified master because of exactly that — the
 *  recency delta, not the T2 tiebreak, produced the expected order.
 *  Red-on-master was re-verified after this fix.) */
const TS_OFFSET_MS = [0, 1000, 1000, 1000, 1000, 2000];

/** Ingest CONTENTS in identical order into `root`, tagged with `pathTag`
 *  (mimics writeMemory's auto path-tag, per the plan's T3 instruction) and
 *  pinned to fixed offsets from NOW so both stores are byte-identical in
 *  every score input, independent of real wall-clock timing. */
function ingestFixture(root: string, pathTag: string): void {
  CONTENTS.forEach((content, i) => {
    const entry: MemoryEntry = createMemory(content, {
      layer: Layer.Episodic,
      tags: [pathTag],
    });
    const ts = new Date(NOW.getTime() + TS_OFFSET_MS[i]).toISOString();
    entry.created = ts;
    entry.lastRetrieved = ts;
    writeEntry(root, entry);
  });
}

describe('recall cross-store determinism', () => {
  let storeA: string;
  let storeB: string;

  beforeEach(() => {
    // Deliberately DIFFERENT directory name shapes (distinct prefixes AND
    // the mkdtemp-generated random suffix), matching the plan's probe
    // setup: rank variance was traced to store-path-dependent behaviour.
    storeA = makeRoot('tiebreak-storeA');
    storeB = makeRoot('tiebreak-storeB-different-name');
    ingestFixture(storeA, 'path:store-a');
    ingestFixture(storeB, 'path:store-b');
  });

  it('hybridSearch returns identical top-K content sequences across differently-named fresh stores', async () => {
    const entriesA = loadAllEntries(storeA, 'default');
    const entriesB = loadAllEntries(storeB, 'default');
    expect(entriesA.length).toBe(CONTENTS.length);
    expect(entriesB.length).toBe(CONTENTS.length);

    const resultsA = await hybridSearch(QUERY, entriesA, {
      budget: 100_000,
      now: NOW,
      hippoRoot: storeA,
      minResults: 1,
    });
    const resultsB = await hybridSearch(QUERY, entriesB, {
      budget: 100_000,
      now: NOW,
      hippoRoot: storeB,
      minResults: 1,
    });

    const contentsA = resultsA.map((r) => r.entry.content);
    const contentsB = resultsB.map((r) => r.entry.content);

    // The acceptance criterion: identical top-K CONTENT sequences,
    // independent of the store's directory name / per-instance ids.
    expect(contentsA).toEqual(contentsB);

    // The unrelated filler doc never matches the probe query.
    expect(contentsA).not.toContain(CONTENTS[0]);

    // The genuine 4-way tie (anagram group: identical BM25 AND identical
    // pinned timestamps -> exactly equal composite scores) is broken by
    // content ascending in BOTH stores — not by scan order / random id,
    // which would order the group differently across the two
    // independently-created stores (and only match lexicographic order
    // with ~1/24 luck).
    const groupOrderA = contentsA.filter((c) => TIE_GROUP_SORTED.includes(c));
    const groupOrderB = contentsB.filter((c) => TIE_GROUP_SORTED.includes(c));
    expect(groupOrderA).toEqual(TIE_GROUP_SORTED);
    expect(groupOrderB).toEqual(TIE_GROUP_SORTED);
  });

  it('searchBothHybrid starts the global load while the local one is still out', async () => {
    const [local, global] = sharingStores(storeA, storeB);
    const events: string[] = [];
    const searchLocal = local.store.sharing.searchEntries.bind(local.store.sharing);
    const searchGlobal = global.store.sharing.searchEntries.bind(global.store.sharing);
    // The local answer waits a turn of the event loop, so a global load that waits on it starts after local:end.
    vi.spyOn(local.store.sharing, 'searchEntries').mockImplementation(async (...args) => {
      events.push('local:start');
      await new Promise((done) => setImmediate(done));
      const found = await searchLocal(...args);
      events.push('local:end');
      return found;
    });
    vi.spyOn(global.store.sharing, 'searchEntries').mockImplementation(async (...args) => {
      events.push('global:start');
      return searchGlobal(...args);
    });

    const results = await searchBothHybrid(QUERY, local, global, {
      tenantId: ALL_TENANTS,
      embedderFor: resolveEmbeddingProvider,
      budget: 100_000,
      now: NOW,
    });

    expect(events).toEqual(['local:start', 'global:start', 'local:end']);
    expect(results.length).toBeGreaterThan(0);
  });

  it('searchBothHybrid returns identical top-K content sequences across differently-named fresh stores', async () => {
    // Empty (non-existent) global root on both sides isolates this to the
    // local-store comparator path (shared.ts) while still exercising the
    // store.ts SQL tiebreaks via loadSearchEntries (FTS/LIKE branches).
    const emptyGlobalA = path.join(os.tmpdir(), 'hippo-tiebreak-no-such-global-a');
    const emptyGlobalB = path.join(os.tmpdir(), 'hippo-tiebreak-no-such-global-b-x');

    const resultsA = await searchBothHybrid(QUERY, ...sharingStores(storeA, emptyGlobalA), {
      tenantId: ALL_TENANTS,
      embedderFor: resolveEmbeddingProvider,
      budget: 100_000,
      now: NOW,
      localBump: 1.0, // remove the local-bias multiplier so this mirrors the plain hybridSearch case
    });
    const resultsB = await searchBothHybrid(QUERY, ...sharingStores(storeB, emptyGlobalB), {
      tenantId: ALL_TENANTS,
      embedderFor: resolveEmbeddingProvider,
      budget: 100_000,
      now: NOW,
      localBump: 1.0,
    });

    const contentsA = resultsA.map((r) => r.entry.content);
    const contentsB = resultsB.map((r) => r.entry.content);
    expect(contentsA).toEqual(contentsB);
    expect([...contentsA].sort()).toEqual(CONTENTS.slice(1).sort());
  });
});

describe('one ranking over the local and the global store', () => {
  let local: string;
  let global: string;

  beforeEach(() => {
    local = makeRoot('both-local');
    global = makeRoot('both-global');
  });

  const seed = (root: string, content: string) =>
    writeEntry(root, { ...createMemory(content), created: NOW.toISOString(), lastRetrieved: NOW.toISOString() });
  const search = (query: string, order: { mmr?: boolean; mmrLambda?: number } = {}) =>
    searchBothHybrid(query, ...sharingStores(local, global), {
      ...order,
      tenantId: ALL_TENANTS,
      embedderFor: resolveEmbeddingProvider,
      now: NOW,
    });

  const withEmbeddings = async (run: () => Promise<void>) => {
    const embeddings = await startHashedEmbeddings();
    try {
      vi.stubEnv('OPENAI_API_KEY', 'test-key-not-secret');
      const config = { embeddings: { provider: 'openai', model: 'hashed-16', apiBaseUrl: embeddings.url } };
      for (const root of [local, global]) writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));
      await run();
    } finally {
      await embeddings.close();
    }
  };

  it('a project note with both words passes a global note with the one that is rare over there', async () => {
    for (const service of ['api', 'web', 'cron', 'mail', 'auth', 'cache', 'search', 'queue', 'batch', 'proxy']) {
      seed(global, `deploy of the ${service} service takes ten minutes`);
    }
    seed(global, 'staging hosts are rebuilt every sunday night');
    seed(local, 'deploy to staging uses the blue green script');
    const results = await search('deploy staging');
    expect(results[0]?.entry.content).toBe('deploy to staging uses the blue green script');
  });

  it('variety moves another fact above near-copies though the global store holds a memory', async () => {
    await withEmbeddings(async () => {
      seed(global, 'coffee machine is on floor two');
      for (const word of ['when', 'if', 'while']) seed(local, `deploy fails ${word} the cache is cold`);
      seed(local, 'deploy needs a signed tag');
      for (const root of [local, global]) await embedAll(localIndex(root));
      const plain = await search('why does the deploy fail', { mmr: false });
      const varied = await search('why does the deploy fail', { mmrLambda: 0.3 });
      const at = (results: typeof plain) => results.findIndex((r) => r.entry.content.includes('signed tag'));
      expect(at(plain)).toBeGreaterThan(1);
      expect(at(varied)).toBe(1);
    });
  });

  it.each(['project', 'global'])(
    'the note with both words comes first when only the %s store has vectors',
    async (embedded) => {
      await withEmbeddings(async () => {
        const [withVectors, without] = embedded === 'project' ? [local, global] : [global, local];
        seed(withVectors, 'deploy to staging uses the blue green script');
        seed(without, 'staging hosts are rebuilt every sunday night');
        for (let n = 1; n <= 40; n++) seed(without, `deploy of service ${n} takes ten minutes`);
        await embedAll(localIndex(withVectors));
        const results = await search('deploy staging');
        expect(results[0]?.entry.content).toBe('deploy to staging uses the blue green script');
      });
    },
  );

  it('a project note with every word passes a global note with two when only the global store has vectors', async () => {
    await withEmbeddings(async () => {
      const wanted = 'Deploy the billing service with make ship-billing after the smoke test is green';
      for (const note of [wanted, 'The linter runs before each commit', 'Dana owns the staging cluster']) {
        seed(local, note);
      }
      seed(global, 'Deploy keys for the old service are in the vault');
      // No word of the question: only the vector step adds these, and each made the words rarer over there.
      for (const note of [
        'I drink tea and not coffee in meetings',
        'Write short sentences in reviews',
        'My keyboard layout is UK',
        'Dark theme in every editor',
        'Prefer composition over inheritance',
        'Keep functions under fifty lines',
      ]) {
        seed(global, note);
      }
      await embedAll(localIndex(global));
      const results = await search('how do I deploy the billing service');
      expect(results[0]?.entry.content).toBe(wanted);
    });
  });
});

it('recall --physics says so when a global memory makes it rank the classic way', async () => {
  const cwd = makeRoot('physics-both', { init: false });
  const env = { ...process.env, HIPPO_HOME: path.join(cwd, 'global'), HIPPO_SKIP_AUTO_INTEGRATIONS: '1' };
  const hippo = (...args: string[]) => runCliAs(args, { cwd, env });
  await hippo('init', '--no-hooks', '--no-schedule', '--no-learn');
  await hippo('remember', 'deploy fails when the cache is cold');
  expect((await hippo('recall', 'deploy fails', '--physics')).stderr).not.toContain('physics ranks one store only');
  await hippo('remember', '--global', 'deploys need a signed tag');
  expect((await hippo('recall', 'deploy fails', '--physics')).stderr).toContain('physics ranks one store only');
  expect((await hippo('recall', 'deploy fails')).stderr).not.toContain('physics ranks one store only');
});

const ANAGRAMS = [
  'zzyzx wombat jackal ocelot signalword',
  'wombat jackal zzyzx ocelot signalword',
  'jackal zzyzx wombat ocelot signalword',
  'ocelot jackal wombat zzyzx signalword',
  'wombat zzyzx ocelot jackal signalword',
];

describe('recall ranking across fresh ingests', () => {
  it('ranks the same data the same whatever ids and arrival order each fresh ingest gives it', async () => {
    const root = makeRoot('tiebreak-prop');
    const at = NOW.toISOString();
    const ingest = (contents: readonly string[], keys: readonly number[], pathTag: string): MemoryEntry[] =>
      contents
        .map((content, i) => ({
          key: keys[i] ?? 0,
          entry: {
            ...createMemory(content, { layer: Layer.Episodic, tags: [pathTag] }),
            created: at,
            lastRetrieved: at,
          },
        }))
        .sort((a, b) => a.key - b.key)
        .map(({ entry }) => entry);
    const rank = async (entries: MemoryEntry[]): Promise<string> =>
      (await hybridSearch(QUERY, entries, { budget: 100_000, now: NOW, hippoRoot: root, minResults: 1 }))
        .map((r) => r.entry.content)
        .join('|');
    const keys = arr(int(0, 99), ANAGRAMS.length + 2, ANAGRAMS.length + 2);
    await forAll(107, 10, both(int(3, ANAGRAMS.length), both(keys, keys)), async ([size, [keysA, keysB]]) => {
      const contents = [...ANAGRAMS.slice(0, size), CONTENTS[5]!, CONTENTS[0]!];
      const a = await rank(ingest(contents, keysA, 'path:store-a'));
      const b = await rank(ingest(contents, keysB, 'path:store-b'));
      expect(a === b ? 'same ranking' : 'rankings differ').toBe('same ranking');
    });
  });
});

const DAY_MS = 86_400_000;
const dayOf = (days: number): string => new Date(NOW.getTime() + days * DAY_MS).toISOString();

const ASKED = ['deploy', 'staging', 'ledger'] as const;
const SIDES = ['project', 'global'] as const;
type Side = (typeof SIDES)[number];
type Saved = readonly (readonly [Side, MemoryEntry])[];

/** Counts the asked words, so a note with more of the question lies nearer to it, with no server and no noise. */
const WORD_COUNTS: EmbeddingProvider = {
  kind: 'openai',
  model: 'word-counts',
  id: 'openai:word-counts',
  isAvailable: () => true,
  embed: async (texts) => texts.map((text) => [...ASKED.map((word) => text.split(word).length - 1), 1]),
};

const RECALL: Omit<RankRecallOptions, 'query'> = {
  budget: 100_000,
  includeSuperseded: false,
  explicitScope: null,
  usePhysics: false,
  physicsConfig: DEFAULT_PHYSICS_CONFIG,
  multihop: false,
  explain: false,
  // The lift of a project note could put a part of the answer before the whole of it.
  localBump: 1,
};

// Recall asks a whole store whether it holds vectors, so a run without them needs a store that never had any.
const makeStores = () => ({
  vectors: { project: makeRoot('project-vectors'), global: makeRoot('global-vectors') },
  words: { project: makeRoot('project-words'), global: makeRoot('global-words') },
});

/** The rows of one tenant in a project store and a global one, and what `hippo recall` finds in them. */
function scene(stores: ReturnType<typeof makeStores>, tenantId: string, withVectors: readonly Side[] = []) {
  const rootOf = (side: Side): string => stores[withVectors.includes(side) ? 'vectors' : 'words'][side];
  const ctx = apiCtx(rootOf('project'), tenantId);
  const { store, config } = apiCtx(rootOf('global'), tenantId);
  const reach = {
    ...rankCtxOf(ctx),
    now: NOW,
    embedderFor: () => WORD_COUNTS,
    global: { store, config, onHippoDb: true },
  };
  const today = { created: dayOf(0), lastRetrieved: dayOf(0), validFrom: dayOf(0) };
  return {
    ctx,
    note: (content: string, over: Partial<MemoryEntry> = {}): MemoryEntry => ({
      ...createMemory(content, { tenantId }),
      ...today,
      ...over,
    }),
    save: async (rows: Saved): Promise<void> => {
      for (const side of SIDES) {
        const own = rows.filter(([at]) => at === side).map(([, row]) => row);
        writeEntriesTogether(rootOf(side), own);
        if (withVectors.includes(side)) await embedAll(localIndex(rootOf(side)), undefined, WORD_COUNTS);
      }
    },
    recall: async (query: string, over: Partial<RankRecallOptions> = {}): Promise<string[]> => {
      const { results } = await rankRecall(reach, { ...RECALL, query, ...over }, BUDGET_RANKED);
      return results.map((r) => r.entry.content);
    },
  };
}
type Scene = ReturnType<typeof scene>;

const HOLDS = [['deploy'], ['staging'], ['staging', 'deploy'], ['staging', 'ledger']] as const;
const partNote = map(both(both(pick(SIDES), pick(HOLDS)), pick([0, 400])), ([[side, holds], daysAhead]) => ({
  side,
  holds,
  daysAhead,
}));
interface TwoStores {
  /** The stores that hold vectors. */
  readonly withVectors: readonly Side[];
  /** How many words are asked: one note holds them all, a part note holds fewer. */
  readonly words: 2 | 3;
  readonly answerIn: Side;
  /** Many notes with one asked word make that word common in one store. */
  readonly crowd: readonly [Side, number];
  readonly parts: readonly { readonly side: Side; readonly holds: readonly string[]; readonly daysAhead: number }[];
  readonly takenOut: 'none' | 'fact';
}
const twoStores = (withVectors: readonly Side[]) =>
  map(
    both(
      both(both(pick([2, 3] as const), pick(SIDES)), both(pick(SIDES), pick([3, 40]))),
      both(arr(partNote, 1, 3), pick(['none', 'fact'] as const)),
    ),
    ([[[words, answerIn], crowd], [parts, takenOut]]): TwoStores => ({
      withVectors,
      words,
      answerIn,
      crowd,
      parts,
      takenOut,
    }),
  );

/** The asked words that a note holds and filler, always eight words: no note may win because it is shorter. */
const textOf = (words: readonly string[], name: string): string =>
  [...words, ...'we keep this one for later use'.split(' ').slice(words.length), name].join(' ');

async function answerComesFirst({ note, save, recall }: Scene, drawn: TwoStores): Promise<void> {
  const { words, answerIn, crowd, parts, takenOut } = drawn;
  const [crowdIn, size] = crowd;
  const asked = ASKED.slice(0, words);
  const answer = note(textOf(asked, 'answer'));
  const fact = note(textOf(['staging'], 'fact'), { extractedFrom: answer.id });
  await save([
    [answerIn, answer],
    ...(takenOut === 'fact' ? [[answerIn, fact] as const] : []),
    ...parts.map(({ side, holds, daysAhead }, i) => {
      const at = { created: dayOf(daysAhead), lastRetrieved: dayOf(daysAhead) };
      return [side, note(textOf(holds.slice(0, words - 1), `part${i}`), at)] as const;
    }),
    ...Array.from({ length: size }, (_, i) => [crowdIn, note(textOf(['deploy'], `crowd${i}`))] as const),
  ]);
  const [first] = await recall(asked.join(' '));
  expect(first, 'the first note of a search over two stores').toBe(answer.content);
}

/** Each version replaces the one before it ten days later; `true` is a version that holds the asked word. */
const versions = both(both(pick(SIDES), arr(pick([true, false]), 2, 4)), int(0, 3));

async function currentVersionOnly(
  { note, save, recall }: Scene,
  [[side, holds], tens]: readonly [readonly [Side, boolean[]], number],
): Promise<void> {
  const rows = holds.map((held, i) =>
    note(`version ${i} of the ${held ? 'deploy' : 'other'} plan`, { validFrom: dayOf(i * 10) }),
  );
  await save(rows.map((row, i) => [side, { ...row, supersededBy: rows[i + 1]?.id ?? null }] as const));
  const shown = (i: number): string => (holds[i] ? rows[i]!.content : '');
  const found = async (asOf?: string): Promise<string> => (await recall('deploy', { asOf })).join(', ');
  const last = holds.length - 1;
  expect(await found(), 'versions that a recall shows').toBe(shown(last));
  expect(await found(dayOf(tens * 10 + 5)), 'versions that a recall of a date shows').toBe(shown(Math.min(last, tens)));
}

const LAYERS = [Layer.Episodic, Layer.Semantic, Layer.Buffer] as const;
/** The word as a person types it, and the form that the notes hold. */
const FORMS = [
  ['deploy', 'deploy'],
  ['mode', 'scrape_mode'],
  ['cafe', 'café'],
] as const;
interface Layers {
  readonly layer: Layer;
  readonly other: Layer;
  readonly count: number;
  /** Rows of the other layer that match better. */
  readonly louder: number;
  readonly form: (typeof FORMS)[number];
}
const layers = map(
  both(both(pick(LAYERS), pick(LAYERS)), both(both(int(1, 3), int(5, 12)), pick(FORMS))),
  ([[layer, other], [[count, louder], form]]): Layers => ({ layer, other, count, louder, form }),
);

async function layerIsFound({ note, save, recall }: Scene, drawn: Layers): Promise<void> {
  const { layer, other, count, louder, form } = drawn;
  const [asked, held] = form;
  const own = Array.from({ length: count }, (_, i) => `the team agreed on ${held} rule ${i}`);
  const crowd = Array.from({ length: other === layer ? 0 : louder }, (_, i) => `${held} ${held} ${held} step ${i}`);
  await save([
    ...own.map((text) => ['project', note(text, { layer })] as const),
    ...crowd.map((text) => ['project', note(text, { layer: other })] as const),
  ]);
  const found = await recall(asked, { layer, budget: 60 });
  expect(found.sort().join(', '), 'rows of the layer that a recall finds').toBe(own.join(', '));
}

const heldAndAsked = both(arr(pick(ASKED), 1, 4), pick([...ASKED, 'pager']));

async function eachRowHoldsTheWord(
  { ctx, note, save }: Scene,
  [held, asked]: readonly [readonly string[], string],
): Promise<void> {
  const texts = held.map((word, i) => `${word} note ${i}`).sort();
  await save(texts.map((text) => ['project', note(text)] as const));
  const { results } = await retrieve(ctx, { query: asked, trace: { recordAs: RECALL_RECORDING.http } });
  const wanted = texts.filter((text) => text.includes(asked));
  const found = results.map((r) => r.content).sort();
  expect(found.join(', '), 'rows that an HTTP recall answers with').toBe(wanted.join(', '));
}

it('a search over two stores puts the note that answers first, and shows none that was replaced', async () => {
  const stores = makeStores();
  let run = 0;
  const next = (withVectors?: readonly Side[]): Scene => scene(stores, `run-${run++}`, withVectors);
  for (const withVectors of [SIDES, ['project'], ['global'], []] as const) {
    await forAll(11, 8, twoStores(withVectors), (drawn) => answerComesFirst(next(withVectors), drawn));
  }
  await forAll(12, 10, versions, (drawn) => currentVersionOnly(next(), drawn));
  await forAll(13, 10, layers, (drawn) => layerIsFound(next(), drawn));
  await forAll(14, 10, heldAndAsked, (drawn) => eachRowHoldsTheWord(next(), drawn));
});
