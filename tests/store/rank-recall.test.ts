// rankRecall in process: what it ranks, what it hands back for the caller to write, and its re-rank stages.

import { describe, it, expect, beforeEach } from 'vitest';
import { resolveEmbeddingProvider } from '../../src/infra/embedding-provider.js';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { loadConfig } from '../../src/host/config-file.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { rankRecall, type RankRecallCtx, type RankRecallOptions } from '../../src/api/recall/pipeline.js';
import { BUDGET_RANKED } from '../../src/api/recall/profiles.js';
import type { RerankerFn } from '../../src/base/ports/reranker.js';
import { makeStore } from '../_helpers/make-root.js';
import { both, forAll, pick } from '../_helpers/property.js';
import { pushGoal, writeEntry } from '../_helpers/root-forms.js';
import { evalNow } from '../../src/infra/eval-switches.js';

let hippoRoot: string;

function seeded(
  content: string,
  id: string,
  extra: Partial<MemoryEntry> = {},
  opts: Parameters<typeof createMemory>[1] = {},
): MemoryEntry {
  return { ...createMemory(content, opts), id, strength: 1, ...extra };
}

function opts(extra: Partial<RankRecallOptions> = {}): RankRecallOptions {
  const config = loadConfig(hippoRoot);
  return {
    query: 'deploy',
    budget: 4000,
    cost: (r) => r.tokens,
    limit: 10,
    includeSuperseded: false,
    explicitScope: null,
    activeScope: null,
    usePhysics: false,
    physicsConfig: config.physics,
    multihop: false,
    mmr: false,
    mmrLambda: 0.7,
    localBump: 1.2,
    explain: false,
    ...extra,
  };
}

function goalLogCount(): number {
  const db = openHippoDb(hippoRoot);
  try {
    // SAFETY: COUNT(*) AS n always returns exactly one row with a numeric n.
    const row = db.prepare('SELECT COUNT(*) AS n FROM goal_recall_log').get() as { n: number };
    return row.n;
  } finally {
    closeHippoDb(db);
  }
}

const ids = (results: { entry: MemoryEntry }[]): string[] => results.map((r) => r.entry.id);
const ctx = (): RankRecallCtx => ({
  now: evalNow(),
  store: sqliteStore(hippoRoot),
  config: loadConfig(hippoRoot),
  tenantId: 'default',
  embedderFor: resolveEmbeddingProvider,
});

describe('rankRecall', () => {
  beforeEach(() => {
    ({ root: hippoRoot } = makeStore('rank-recall'));
    writeEntry(hippoRoot, seeded('deploy pipeline uses blue green rollout', 'mem_rank_plain'));
    writeEntry(
      hippoRoot,
      seeded('private deploy token rotation', 'mem_rank_private', {}, { scope: 'slack:private:C1' }),
    );
    writeEntry(
      hippoRoot,
      seeded('deploy target was the old cluster', 'mem_rank_old', { supersededBy: 'mem_rank_plain' }),
    );
    writeEntry(hippoRoot, seeded('deploy goal work on the runner', 'mem_rank_goal', {}, { tags: ['goal-alpha'] }));
    writeEntry(
      hippoRoot,
      seeded(
        'deploy trace: promoted the canary',
        'mem_rank_trace',
        {},
        { layer: Layer.Trace, traceOutcome: 'success' },
      ),
    );
  });

  // Private and superseded rows are excluded in SQL, so they are pre-candidate: neither counted nor dropped.
  it('ranks the admitted pool and leaves out private and superseded rows', async () => {
    const rank = await rankRecall(ctx(), opts(), BUDGET_RANKED);
    expect(ids(rank.results).sort()).toEqual(['mem_rank_goal', 'mem_rank_plain', 'mem_rank_trace']);
    expect(rank.droppedPreRank).toBe(0);
    expect(rank.totalCandidates).toBe(3);
  });

  it('an explicit scope unlocks that private scope on top of the default set', async () => {
    const rank = await rankRecall(ctx(), opts({ explicitScope: 'slack:private:C1' }), BUDGET_RANKED);
    expect(ids(rank.results)).toContain('mem_rank_private');
    expect(ids(rank.results)).toContain('mem_rank_plain');
  });

  it('returns the goal-stack log rows and writes none of them', async () => {
    await pushGoal(hippoRoot, { sessionId: 's-rank', tenantId: 'default', goalName: 'goal-alpha' });
    const rank = await rankRecall(ctx(), opts({ boost: { sessionId: 's-rank' } }), BUDGET_RANKED);
    expect(rank.goalRecallLog.map((r) => r.memoryId)).toEqual(['mem_rank_goal']);
    expect(ids(rank.results)[0]).toBe('mem_rank_goal');
    expect(goalLogCount()).toBe(0);
  });

  it('the layer stage keeps only the named layer', async () => {
    const rank = await rankRecall(ctx(), opts({ layer: Layer.Trace }), BUDGET_RANKED);
    expect(ids(rank.results)).toEqual(['mem_rank_trace']);
  });
});

describe('rankRecall re-rank stages', () => {
  const put = (id: string, content: string, extra: Partial<MemoryEntry> = {}): void => {
    writeEntry(hippoRoot, { ...createMemory(content), id, strength: 1, ...extra });
  };
  const rank = (extra: Partial<RankRecallOptions> = {}) => rankRecall(ctx(), opts(extra), BUDGET_RANKED);

  beforeEach(() => {
    ({ root: hippoRoot } = makeStore('rank-rerank'));
  });

  it('evcAdaptive puts the newest of several near-duplicate hits first', async () => {
    put('mem_old', 'deploy target is the cluster in region east zone one', { created: '2024-01-01T00:00:00.000Z' });
    put('mem_mid', 'deploy target is the cluster in region east zone two', { created: '2025-01-01T00:00:00.000Z' });
    put('mem_new', 'deploy target is the cluster in region east zone three', { created: '2026-01-01T00:00:00.000Z' });

    const r = await rank({ evcAdaptive: true });
    expect(ids(r.results)).toEqual(['mem_new', 'mem_mid', 'mem_old']);
  });

  it('evcAdaptive leaves the order alone when the top hits are about different things', async () => {
    put('mem_a', 'deploy rollback needs the previous image tag', { created: '2024-01-01T00:00:00.000Z' });
    put('mem_b', 'deploy windows close friday afternoon for the release train', {
      created: '2026-01-01T00:00:00.000Z',
    });

    const plain = ids((await rank()).results);
    expect(ids((await rank({ evcAdaptive: true })).results)).toEqual(plain);
  });

  it('evcAdaptive leaves the order alone for two "Yes." rows under different lead-ins', async () => {
    put('mem_old', 'Yes.', {
      leadIn: 'user: does the deploy canary roll out region by region, deploy first to east?',
      created: '2024-01-01T00:00:00.000Z',
    });
    put('mem_new', 'Yes.', {
      leadIn: 'user: must a dba sign off the deploy before friday?',
      created: '2026-01-01T00:00:00.000Z',
    });

    const plain = ids((await rank()).results);
    // Without this order the check below would pass when the stage swaps the rows.
    expect(plain).toEqual(['mem_old', 'mem_new']);
    expect(ids((await rank({ evcAdaptive: true })).results)).toEqual(plain);
  });

  it('a reranker reorders its top K, its score replaces the old one, and the tail keeps its place', async () => {
    put('mem_1', 'deploy deploy deploy pipeline notes');
    put('mem_2', 'deploy pipeline notes for the runner');
    put('mem_3', 'deploy notes from the older runner setup and its long history of retries');
    const base = ids((await rank()).results);

    const reverse: RerankerFn = async (_q, results) =>
      [...results]
        .reverse()
        .map((r, i) => ({ ...r, rerankScore: 10 - i, preRerankRank: r.preRerankRank ?? 0, postRerankRank: 0 }));
    const r = await rank({ reranker: { fn: reverse, topK: 2 }, why: true });

    expect(ids(r.results)).toEqual([base[1], base[0], base[2]]);
    expect(r.results.map((x) => x.score).slice(0, 2)).toEqual([10, 9]);
    expect(r.results.map((x) => [x.preRerankRank, x.postRerankRank])).toEqual([
      [2, 1],
      [1, 2],
      [undefined, undefined],
    ]);
    expect(r.results[0].rerankTrace?.at(-1)).toMatchObject({ stage: 'reranker', scoreAfter: 10 });
  });

  it('filterConflicts drops superseded rows and down-ranks a row whose recorded conflict is also present', async () => {
    put('mem_strong', 'deploy deploy deploy uses the blue cluster', { conflictsWith: ['mem_weak'] });
    put('mem_weak', 'deploy uses the green cluster', { conflictsWith: ['mem_strong'] });
    put('mem_free', 'deploy checklist lives in the wiki');

    const plain = await rank();
    const before = new Map(plain.results.map((x) => [x.entry.id, x.score]));
    const r = await rank({ filterConflicts: true, why: true });
    const strong = r.results.find((x) => x.entry.id === 'mem_strong')!;
    expect(strong.score).toBeCloseTo(before.get('mem_strong')! * 0.3);
    expect(strong.rerankTrace?.at(-1)).toMatchObject({ stage: 'interference', multiplier: 0.3 });
    expect(r.results.find((x) => x.entry.id === 'mem_free')!.rerankTrace).toBeUndefined();
  });

  it('valueAware lifts rows with good outcome history and sinks ones with bad, clamped to 0.7..1.3', async () => {
    put('mem_good', 'deploy step that worked', { outcomePositive: 9 });
    put('mem_bad', 'deploy step that failed', { outcomeNegative: 9 });
    put('mem_none', 'deploy step never rated');

    const before = new Map((await rank()).results.map((x) => [x.entry.id, x.score]));
    const r = await rank({ valueAware: true, why: true });
    const after = new Map(r.results.map((x) => [x.entry.id, x]));
    expect(after.get('mem_good')!.score).toBeCloseTo(before.get('mem_good')! * 1.3);
    expect(after.get('mem_bad')!.score).toBeCloseTo(before.get('mem_bad')! * 0.7);
    expect(after.get('mem_none')!.rerankTrace).toBeUndefined();
    expect(after.get('mem_good')!.rerankTrace?.at(-1)).toMatchObject({ stage: 'value' });
  });

  it('rerankUtility weights each row by its strength', async () => {
    put('mem_firm', 'deploy rule one', { strength: 1 });
    put('mem_faint', 'deploy rule two', { strength: 0 });

    const before = new Map((await rank()).results.map((x) => [x.entry.id, x]));
    const r = await rank({ rerankUtility: true, why: true });
    const faint = r.results.find((x) => x.entry.id === 'mem_faint')!;
    const tokensMult = 1 - Math.min(0.3, before.get('mem_faint')!.tokens / 10000);
    expect(faint.score).toBeCloseTo(before.get('mem_faint')!.score * 0.5 * tokensMult);
    expect(faint.rerankTrace?.at(-1)).toMatchObject({ stage: 'utility' });
  });

  it('salience halves a never-recalled row and leaves a well-recalled one alone', async () => {
    put('mem_hot', 'deploy fact recalled often', { retrievalCount: 10 });
    put('mem_cold', 'deploy fact never recalled', { retrievalCount: 0 });

    const before = new Map((await rank()).results.map((x) => [x.entry.id, x.score]));
    const r = await rank({ salienceThreshold: 5, why: true });
    const after = new Map(r.results.map((x) => [x.entry.id, x]));
    expect(after.get('mem_hot')!.rerankTrace).toBeUndefined();
    expect(after.get('mem_cold')!.score).toBeCloseTo(before.get('mem_cold')! * 0.5);
    expect(after.get('mem_cold')!.rerankTrace?.at(-1)).toMatchObject({
      stage: 'retrieval-count-downweight',
      multiplier: 0.5,
    });
  });

  it('asOf returns the row that was true at that date, before or after its successor took over', async () => {
    put('mem_v1', 'deploy region was us-east', { validFrom: '2024-01-01T00:00:00.000Z', supersededBy: 'mem_v2' });
    put('mem_v2', 'deploy region is eu-west', { validFrom: '2025-06-01T00:00:00.000Z' });

    expect(ids((await rank({ asOf: '2025-01-01T00:00:00.000Z' })).results)).toEqual(['mem_v1']);
    expect(ids((await rank({ asOf: '2026-01-01T00:00:00.000Z' })).results)).toEqual(['mem_v2']);
    expect(ids((await rank({ asOf: '2023-01-01T00:00:00.000Z' })).results)).toEqual([]);
  });

  it('salience re-sort keeps finite, infinite, and NaN reranker scores in total descending order', async () => {
    put('mem_a', 'deploy deploy deploy deploy note', { retrievalCount: 10 });
    put('mem_b', 'deploy deploy deploy note', { retrievalCount: 0 });
    put('mem_c', 'deploy deploy note', { retrievalCount: 10 });
    put('mem_d', 'deploy note', { retrievalCount: 0 });
    const weight = new Map([
      ['mem_a', 1],
      ['mem_b', 0.5],
      ['mem_c', 1],
      ['mem_d', 0.5],
    ]);
    const rankWith = async (given: ReadonlyMap<string, number>): Promise<Array<[string, number]>> => {
      const fn: RerankerFn = async (_q, items) =>
        items.map((item) => ({
          ...item,
          rerankScore: given.get(item.entry.id)!,
          preRerankRank: item.preRerankRank ?? 0,
          postRerankRank: 0,
        }));
      const ranked = await rank({ reranker: { fn, topK: 4 }, salienceThreshold: 5 });
      return ranked.results.map((r) => [r.entry.id, r.score]);
    };
    expect(
      await rankWith(
        new Map([
          ['mem_a', 8],
          ['mem_b', 10],
          ['mem_c', 1],
          ['mem_d', 0],
        ]),
      ),
    ).toEqual([
      ['mem_a', 8],
      ['mem_b', 5],
      ['mem_c', 1],
      ['mem_d', 0],
    ]);
    const pool = [Number.POSITIVE_INFINITY, 10, 8, 2, 0, Number.NEGATIVE_INFINITY, Number.NaN];
    const spec = both(both(pick(pool), pick(pool)), both(pick(pool), pick(pool)));
    await forAll(0x6101, 30, spec, async ([[a, b], [c, d]]) => {
      const given = new Map([
        ['mem_a', a],
        ['mem_b', b],
        ['mem_c', c],
        ['mem_d', d],
      ]);
      const got = await rankWith(given);
      expect(got.map(([id]) => id).sort()).toEqual(['mem_a', 'mem_b', 'mem_c', 'mem_d']);
      for (const [id, score] of got) expect(score).toBe(given.get(id)! * weight.get(id)!);
      for (let i = 1; i < got.length; i++) {
        const prev = got[i - 1]![1];
        const curr = got[i]![1];
        if (Number.isNaN(prev)) expect(curr).toBeNaN();
        else if (!Number.isNaN(curr)) expect(prev).toBeGreaterThanOrEqual(curr);
      }
    });
  });
});
