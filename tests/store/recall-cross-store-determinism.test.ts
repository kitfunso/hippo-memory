/**
 * Acceptance test for docs/plans/2026-07-09-recall-determinism.md T2/T3:
 * "two fresh identical ingests (different store paths) produce identical
 * top-K recall content sequences." This FAILED on master before T2 (SQLite
 * scan order / crypto.randomUUID() ids decided unbroken score ties; see the
 * plan's "Root cause" section for the empirical probe).
 *
 * Provider-agnostic on purpose: no embedding index is ever saved for either
 * store, so `loadEmbeddingIndex` returns `{}` and hybridSearch's
 * `entries.some((e) => (idx[e.id]?.length ?? 0) > 0)` gate keeps
 * `useEmbeddings` false regardless of whether @xenova/transformers happens
 * to be installed in the test environment — every assertion here exercises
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
import { loadAllEntries } from '../_helpers/root-forms.js';
import { ALL_TENANTS } from '../../src/base/util/tenant.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { arr, both, forAll, int } from '../_helpers/property.js';

const { writeEntry } = sessionPerTest();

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
