import { describe, it, expect, beforeEach, vi } from 'vitest';
import { consolidate } from '../../src/index.js';
import { createMemory } from '../../src/entry/memory.js';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { DAY_MS } from '../../src/base/util/time.js';
import { makeRoot } from '../_helpers/make-root.js';
import { deleteEntry, loadAllEntries, readEntry, writeEntry } from '../_helpers/root-forms.js';
import { supersedeNow } from '../_helpers/supersede-now.js';
import { initTestStore } from '../_helpers/store-template.js';
import { FIXED_NOW, pinClock } from '../_helpers/fixed-clock.js';
import {
  forceMarkDirty,
  makeChild,
  makeOkFetcher,
  makeScriptedFetcher,
  makeSummary,
  rejectValue,
} from '../_helpers/dag-rebuild.js';
import { runConsolidation } from '../../src/domain/consolidate/sleep.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { loadConfig } from '../../src/host/config-file.js';
import { calculateStrength, PRODUCTION_STRENGTH } from '../../src/base/memory/strength.js';
import { storeExtractedFacts } from '../../src/domain/learn/extract.js';
import { sessionDecayContext } from '../../src/domain/consolidate/decay.js';
import type { Llm } from '../../src/base/ports/llm.js';
import { rebuildRetryAfter } from '../../src/domain/consolidate/retry-holds.js';
import { arr, both, forAll, map, pick } from '../_helpers/property.js';

pinClock();

const RETRY_HOLD_DAYS = 30;

let tmpDir: string;

beforeEach(() => {
  tmpDir = makeRoot('batch-extract', { init: false });
});

describe('Batch extraction during consolidation', () => {
  it('reports extractionCandidates for episodic memories without facts', async () => {
    initTestStore(tmpDir);

    const ep1 = createMemory('the deploy pipeline uses blue-green strategy on kubernetes', {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      layer: Layer.Episodic,
    });
    const ep2 = createMemory('redis cache eviction policy is set to allkeys-lru in production', {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      layer: Layer.Episodic,
    });
    writeEntry(tmpDir, ep1);
    writeEntry(tmpDir, ep2);

    const result = await consolidate(tmpDir, { dryRun: false, now: FIXED_NOW });

    expect(result.extractionCandidates).toBe(2);
    expect(result.extracted).toBe(0);
  });

  it('skips episodic memories that already have extracted facts', async () => {
    initTestStore(tmpDir);

    const ep = createMemory('nginx reverse proxy listens on port 443 with TLS termination', {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      layer: Layer.Episodic,
    });
    writeEntry(tmpDir, ep);

    const fact = createMemory('nginx listens on port 443', {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      layer: Layer.Semantic,
      tags: ['extracted'],
      extractedFrom: ep.id,
    });
    writeEntry(tmpDir, fact);

    const result = await consolidate(tmpDir, { dryRun: false, now: FIXED_NOW });

    expect(result.extractionCandidates).toBe(0);
  });

  it('does not offer an episodic memory whose superseded_by is blank: a blank link counts as superseded', async () => {
    initTestStore(tmpDir);

    const live = createMemory('redis cache eviction policy is set to allkeys-lru in production', {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      layer: Layer.Episodic,
    });
    const blank = createMemory('the deploy pipeline uses blue-green strategy on kubernetes', {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      layer: Layer.Episodic,
    });
    writeEntry(tmpDir, live);
    writeEntry(tmpDir, blank);
    // The writer stores NULL for a blank link, so SQL makes the blank. The subject is the read, so its strength is
    // pinned to the decayed value the sleep computes and no strength refresh rewrites the row.
    const db = openHippoDb(tmpDir);
    try {
      const decayed = calculateStrength(blank, FIXED_NOW, PRODUCTION_STRENGTH, {
        decayBasis: loadConfig(tmpDir).decayBasis,
        ...sessionDecayContext({ sleepCount: 0, recentRuns: [] }),
      });
      db.prepare(`UPDATE memories SET superseded_by = '', strength = ? WHERE id = ?`).run(decayed, blank.id);
    } finally {
      closeHippoDb(db);
    }

    const result = await consolidate(tmpDir, { dryRun: false, now: FIXED_NOW });

    expect(result.extractionCandidates).toBe(1);
  });
});

describe('Empty extraction marks', () => {
  const SOURCE = 'the deploy pipeline uses blue-green strategy on kubernetes';
  const FACT = 'Alice prefers the blue-green deploy strategy on kubernetes';
  const FACT_REPLY = JSON.stringify([{ content: FACT, tags: ['speaker:Alice'], valence: 'neutral' }]);
  const GOOD = 'the staging cluster runs on three spot instances in eu-west-2';

  // Pinned, so no decay removes a source between the sleeps of a test.
  const episodic = (content: string, created = FIXED_NOW): MemoryEntry => ({
    ...createMemory(content, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, layer: Layer.Episodic, pinned: true }),
    created: created.toISOString(),
  });
  const sleepAt = (fetcher: typeof fetch, days = 0) =>
    consolidate(tmpDir, { now: new Date(FIXED_NOW.getTime() + days * DAY_MS), fetcher });

  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    initTestStore(tmpDir);
  });

  it.each(['[]', '```json\n[]\n```'])(
    'skips an unchanged source with a young mark after the reply %j',
    async (reply) => {
      writeEntry(tmpDir, episodic(SOURCE));
      const fetcher = makeOkFetcher(reply);

      const first = await sleepAt(fetcher);
      const second = await sleepAt(fetcher);

      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(first).toMatchObject({ extractionCandidates: 1, extractionHeld: 0 });
      expect(second).toMatchObject({ extractionCandidates: 0, extractionHeld: 1 });
    },
  );

  it('offers the source again once its text changes', async () => {
    const source = episodic(SOURCE);
    writeEntry(tmpDir, source);
    const fetcher = makeOkFetcher('[]');
    await sleepAt(fetcher);

    writeEntry(tmpDir, { ...source, content: `${SOURCE}, with canary releases first` });
    const second = await sleepAt(fetcher);

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(second).toMatchObject({ extractionCandidates: 1, extractionHeld: 0 });
  });

  it('offers the source again after the mark is 30 days old', async () => {
    writeEntry(tmpDir, episodic(SOURCE));
    const fetcher = makeOkFetcher('[]');
    await sleepAt(fetcher);

    await sleepAt(fetcher, 29);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await sleepAt(fetcher, 31);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('marks a source whose every fact a tombstone refuses', async () => {
    writeEntry(tmpDir, episodic(SOURCE));
    rejectValue(tmpDir, 'default', FACT);
    const fetcher = makeOkFetcher(FACT_REPLY);

    const first = await sleepAt(fetcher);
    await sleepAt(fetcher);

    expect(first.extracted).toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not mark a source whose facts all fail the quality check', async () => {
    writeEntry(tmpDir, episodic(SOURCE));
    // Ends on "to be", a cut-off sentence the quality check rejects.
    const fetcher = makeOkFetcher(
      JSON.stringify([{ content: 'Found local migration files to be', tags: [], valence: 'neutral' }]),
    );

    await sleepAt(fetcher);
    const second = await sleepAt(fetcher);

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(second).toMatchObject({ extractionCandidates: 1, extractionHeld: 0 });
  });

  it.each([
    ['an empty reply', ''],
    ['a reply that is not an array', '{}'],
    ['an array of unusable items', '[{"content":"ab"},{"content":42}]'],
    ['prose that only names an empty list', 'Send the full text; I would answer [] if it holds no facts.'],
    ['one fact sent as a bare object with no tags', '{"content":"Alice prefers blue-green deploys","tags":[]}'],
  ])('does not mark a source after %s', async (_name, reply) => {
    writeEntry(tmpDir, episodic(SOURCE));
    const fetcher = makeOkFetcher(reply);

    await sleepAt(fetcher);
    const second = await sleepAt(fetcher);

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(second).toMatchObject({ extractionCandidates: 1, extractionHeld: 0 });
  });

  it.each([
    ['in a code fence', '```json\n' + FACT_REPLY + '\n```'],
    ['behind a lead-in', `Here are the facts:\n${FACT_REPLY}`],
    ['inside an object', `{"facts":${FACT_REPLY}}`],
  ])('stores the facts of a list sent %s', async (_name, reply) => {
    writeEntry(tmpDir, episodic(SOURCE));

    expect((await sleepAt(makeOkFetcher(reply))).extracted).toBe(1);
  });

  it('asks the default model with room for its thinking, and stores nothing from a cut reply', async () => {
    writeEntry(tmpDir, episodic(SOURCE));
    const fetcher = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ content: [{ text: FACT_REPLY }], stop_reason: 'max_tokens' })),
    );

    const result = await sleepAt(fetcher);

    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({
      model: 'claude-sonnet-5-6',
      max_tokens: 4096,
    });
    expect(result.extracted).toBe(0);
  });

  it('offers a source behind a full batch of marked ones on the next sleep', async () => {
    const subjects = ['postgres', 'redis', 'nginx', 'kafka', 'vault', 'consul', 'istio', 'envoy', 'airflow'];
    const queue = Array.from({ length: 21 }, (_, i) =>
      episodic(
        `${subjects[i % subjects.length]} backup ${i} runs at ${i + 1}:00 utc under the ${['night', 'day'][i % 2]} schedule`,
        new Date(FIXED_NOW.getTime() - (60 - i) * 1000),
      ),
    );
    for (const source of [...queue, episodic(GOOD, new Date(FIXED_NOW.getTime() - 1000))]) {
      writeEntry(tmpDir, source);
    }
    const fetcher = makeScriptedFetcher((_call, prompt) => (prompt.includes(GOOD) ? FACT_REPLY : '[]'));

    const first = await sleepAt(fetcher);
    expect(fetcher).toHaveBeenCalledTimes(20);
    const second = await sleepAt(fetcher);

    expect(first).toMatchObject({ extractionCandidates: 22, extractionHeld: 0, extracted: 0 });
    expect(second).toMatchObject({ extractionCandidates: 2, extractionHeld: 20, extracted: 1 });
    expect(fetcher).toHaveBeenCalledTimes(22);
  });

  it('offers a marked source again when the marks cannot be read, and the sleep still completes', async () => {
    writeEntry(tmpDir, episodic(SOURCE));
    await sleepAt(makeOkFetcher('[]'));
    const local = sqliteStore(tmpDir);
    const store = {
      ...local,
      consolidation: {
        ...local.consolidation,
        emptyExtractions: () => Promise.reject(new Error('meta read failed')),
      },
    };
    const send = vi.fn<Llm['send']>(async () => ({ ok: true, text: '[]' }));

    const result = await runConsolidation(store, {
      strength: PRODUCTION_STRENGTH,
      now: FIXED_NOW,
      config: loadConfig(tmpDir),
      tenantId: 'default',
      llm: { send },
    });

    expect(send).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ extractionCandidates: 1, extractionHeld: 0 });
  });
});

describe('work the model keeps failing on', () => {
  const SOURCE = 'the deploy pipeline uses blue-green strategy on kubernetes';
  const CHILD = 'held child fact about the nightly backup window';
  const HOUR = 3_600_000;
  const DAY = DAY_MS;
  const pinned = (entry: MemoryEntry): MemoryEntry => ({ ...entry, pinned: true });

  it('goes back to the model only when its hold ends: a summary after three failed rebuilds, a source after an empty extraction', async () => {
    const gaps = map(
      both(arr(pick([HOUR, 6 * HOUR, DAY, 2 * DAY, 31 * DAY]), 2, 2), pick([HOUR, 6 * HOUR])),
      ([early, last]) => [...early, last],
    );
    await forAll(0x3403, 2, gaps, async (steps) => {
      const dir = makeRoot('sleep-holds', { init: false });
      initTestStore(dir);
      const summary = pinned(makeSummary('a summary the model cannot rebuild'));
      writeEntry(dir, summary);
      writeEntry(dir, { ...pinned(makeChild(summary.id, CHILD)), layer: Layer.Semantic });
      forceMarkDirty(dir, summary.id);
      writeEntry(
        dir,
        pinned(createMemory(SOURCE, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, layer: Layer.Episodic })),
      );
      const store = sqliteStore(dir);
      const config = loadConfig(dir);
      const sent: string[] = [];
      const send: Llm['send'] = async ({ prompt }) => {
        if (prompt.includes(CHILD)) sent.push('rebuild');
        if (prompt.includes(SOURCE)) sent.push('extract');
        return { ok: true, text: prompt.includes(SOURCE) ? '[]' : 'too short' };
      };
      let failures = 0;
      let retryAfter: string | null = null;
      let markedAt: number | null = null;
      const expected: string[][] = [];
      const seen: string[][] = [];
      let at = FIXED_NOW.getTime();
      for (const gap of [0, ...steps]) {
        at += gap;
        const rebuild = retryAfter === null || Date.parse(retryAfter) <= at;
        if (rebuild) retryAfter = rebuildRetryAfter(++failures, new Date(at));
        const extract = markedAt === null || at - markedAt >= RETRY_HOLD_DAYS * DAY;
        if (extract) markedAt = at;
        expected.push([...(extract ? ['extract'] : []), ...(rebuild ? ['rebuild'] : [])]);
        await runConsolidation(store, {
          strength: PRODUCTION_STRENGTH,
          now: new Date(at),
          config,
          tenantId: 'default',
          llm: { send },
        });
        seen.push(sent.splice(0));
      }
      expect(seen).toEqual(expected);
    });
  });
});

describe('topic summaries from extracted facts', () => {
  const fetcher = () => makeOkFetcher('a synthetic topic summary of the facts');
  const facts = (who: string) =>
    ['ships on Fridays', 'reviews every migration', 'owns the deploy runbook'].map((what) => ({
      content: `${who} ${what} for the platform team`,
      tags: [`speaker:${who}`],
      valence: 'neutral' as const,
    }));
  const source = (): MemoryEntry => {
    const entry = createMemory('standup notes about the platform team', {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      layer: Layer.Episodic,
      pinned: true,
    });
    writeEntry(tmpDir, entry);
    return entry;
  };
  const extract = (who: string, list = facts(who)) =>
    storeExtractedFacts(sqliteStore(tmpDir), {
      source: source(),
      facts: list,
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      now: FIXED_NOW,
    });
  const sleep = (model: typeof fetch) => consolidate(tmpDir, { now: FIXED_NOW, fetcher: model });

  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    initTestStore(tmpDir);
  });

  it('summarizes the facts that extraction stores', async () => {
    const stored = await extract('Alice');

    expect(stored.map((fact) => fact.dagLevel)).toEqual([1, 1, 1]);

    expect(await sleep(fetcher())).toMatchObject({ dagSummariesCreated: 1 });
  });

  it('takes level 0 facts that name their source, and no other level 0 row tagged extracted', async () => {
    const from = source().id;
    for (const [who, extractedFrom] of [
      ['Alice', from],
      ['Bob', undefined],
    ] as const) {
      for (const { content, tags } of facts(who)) {
        const old = createMemory(content, {
          baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
          layer: Layer.Semantic,
          tags: ['extracted', ...tags],
          extractedFrom,
        });
        writeEntry(tmpDir, old);
      }
    }

    expect(await sleep(fetcher())).toMatchObject({ dagCandidateClusters: 1, dagSummariesCreated: 1 });
  });

  it('builds no more summaries in one sleep than the cap, and the next sleep goes on', async () => {
    await extract('Alice');
    await extract('Bob');
    const send = vi.fn<Llm['send']>(async () => ({ ok: true, text: 'a synthetic topic summary of the facts' }));
    const capped = () =>
      runConsolidation(sqliteStore(tmpDir), {
        strength: PRODUCTION_STRENGTH,
        now: FIXED_NOW,
        config: { ...loadConfig(tmpDir), runtime: { dagRebuildCap: 1 } },
        tenantId: 'default',
        llm: { send },
      });

    expect(await capped()).toMatchObject({ dagSummariesCreated: 1 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await capped()).toMatchObject({ dagSummariesCreated: 1 });
    expect(send).toHaveBeenCalledTimes(2);
  });

  const run = (send: Llm['send']) =>
    runConsolidation(sqliteStore(tmpDir), {
      strength: PRODUCTION_STRENGTH,
      now: FIXED_NOW,
      config: loadConfig(tmpDir),
      tenantId: 'default',
      llm: { send },
    });
  const reply = { ok: true as const, text: 'a synthetic topic summary of the facts' };

  it('builds 20 summaries in one sleep by default, then the rest', async () => {
    for (let n = 0; n < 21; n++) await extract(`Person${n}`);
    const send = vi.fn<Llm['send']>(async () => reply);

    expect(await run(send)).toMatchObject({ dagSummariesCreated: 20 });
    expect(await run(send)).toMatchObject({ dagSummariesCreated: 1 });
    expect(send).toHaveBeenCalledTimes(21);
    // 21 clusters and two sleeps pass the usual 5 s on a slow CI runner.
  }, 30_000);

  it('keeps a forget and a supersede made during a model call, and writes no summary of a changed cluster', async () => {
    await extract('Alice');
    const [gone, old] = await extract('Bob');
    const ctx = { hippoRoot: tmpDir, tenantId: 'default', actor: { subject: 'cli', role: 'admin' as const } };
    let successor = '';
    const send = vi.fn<Llm['send']>(async () => {
      if (successor === '') {
        deleteEntry(tmpDir, gone!.id);
        successor = await supersedeNow(ctx, old!.id, 'Bob now reviews no migrations');
      }
      return reply;
    });

    expect(await run(send)).toMatchObject({ dagSummariesCreated: 1 });
    expect(readEntry(tmpDir, gone!.id)).toBeNull();
    expect(readEntry(tmpDir, old!.id)?.supersededBy).toBe(successor);
  });

  it('marks a summary of unmarked old facts untrusted when their source is connector text', async () => {
    const from = createMemory('a message from a shared channel', {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      layer: Layer.Episodic,
      tags: ['source:slack'],
      pinned: true,
    });
    writeEntry(tmpDir, from);
    for (const { content, tags } of facts('Mallory')) {
      writeEntry(
        tmpDir,
        createMemory(content, {
          baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
          layer: Layer.Semantic,
          tags: ['extracted', ...tags],
          extractedFrom: from.id,
        }),
      );
    }

    await run(async () => reply);

    const summaries = loadAllEntries(tmpDir, 'default').filter((e) => e.dagLevel === 2);
    expect(summaries.map((e) => e.tags.includes('untrusted-origin'))).toEqual([true]);
  });

  it.each([
    ['forgotten', (fact: MemoryEntry) => deleteEntry(tmpDir, fact.id)],
    ['held for review', (fact: MemoryEntry) => writeEntry(tmpDir, { ...fact, scope: 'quarantine:private:test' })],
  ])('summarizes the rest in the next sleep when a fact is %s during a model call', async (_case, remove) => {
    const [first] = facts('Bob');
    const list = [...facts('Bob'), { ...first!, content: 'Bob keeps the pager rota for the platform team' }];
    const [gone] = await extract('Bob', list);
    let calls = 0;
    // Echoes the prompt, so the summary quotes every fact the model was shown.
    const send: Llm['send'] = async ({ prompt }) => {
      if (calls++ === 0) remove(gone!);
      return { ok: true, text: prompt };
    };

    expect(await run(send)).toMatchObject({ dagSummariesCreated: 0 });
    expect(await run(send)).toMatchObject({ dagSummariesCreated: 1 });
    const [summary] = loadAllEntries(tmpDir, 'default').filter((e) => e.dagLevel === 2);
    expect(summary!.content).toContain('owns the deploy runbook');
    expect(summary!.content).not.toContain(gone!.content);
  });
});
