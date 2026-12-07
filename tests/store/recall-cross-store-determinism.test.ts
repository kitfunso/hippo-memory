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

import { describe, it, expect, beforeEach } from 'vitest';
import { resolveEmbeddingProvider } from '../../src/infra/embedding-provider.js';
import * as os from 'node:os';
import * as path from 'node:path';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { hybridSearch } from '../../src/entry/folder-search.js';
import { searchBothHybrid } from '../../src/domain/sharing/search-both.js';
import { sharingStores } from '../_helpers/sharing-stores.js';
import { makeRoot } from '../_helpers/make-root.js';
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
