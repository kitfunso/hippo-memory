// P7 gate: contextGet with a query ranks recall's FTS candidate window from each store, never the whole store.
import type { FullContext } from '../_helpers/api-ctx.js';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeEntryDbOnly } from '../../src/store/sqlite/entries/entry-writes.js';
import { VECTOR_CANDIDATE_LIMIT } from '../../src/base/ports/store/vectors.js';
import { DEFAULT_SEARCH_CANDIDATE_LIMIT } from '../../src/base/rank/search-types.js';
import { embedAll } from '../../src/domain/search/embed-memories.js';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import type { DeliveryObserver } from '../../src/api/delivery/delivery-recorder.js';
import { contextGet, adminActor, forget } from '../../src/api/index.js';
import { DEFAULT_CONTEXT_BUDGET } from '../../src/api/context/context.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { recordStatementsAsync, countMatching } from '../_helpers/count-statements.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { both, forAll, int, pick } from '../_helpers/property.js';
import { localIndex } from '../_helpers/cli-stores.js';
import { startHashedEmbeddings } from '../_helpers/hashed-embedding-server.js';
import { writeEntriesTogether } from '../_helpers/root-forms.js';

// Each store holds several windows of matches (DEFAULT_SEARCH_CANDIDATE_LIMIT is 200), enough for a cap to show.
const ROWS = 2_000;
const GLOBAL_ROWS = 300;
const OWN_ROWS = 10;
const QUERY = 'deploy step';

function fill(root: string, count: number, label: string, origin: (i: number) => string): void {
  const db = openHippoDb(root);
  db.exec('BEGIN');
  try {
    for (let i = 0; i < count; i++) {
      writeEntryDbOnly(db, {
        ...createMemory(`${label} note ${i} about the deploy step w${i % 97}`, { tags: [`t${i % 7}`] }),
        originProject: origin(i),
      });
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    closeHippoDb(db);
  }
}

// Every seeded row prices at 10 or 11 tokens and each window holds more than the default budget fits, so the count
// lands in this band; which rows rank first sets the exact spot.
function expectBudgetFilled(count: number): void {
  expect(count).toBeGreaterThanOrEqual(Math.floor(DEFAULT_CONTEXT_BUDGET / 11));
  expect(count).toBeLessThanOrEqual(Math.floor(DEFAULT_CONTEXT_BUDGET / 10));
}

/** Counts every row the loader hands to admission, which is every row the search can rank. */
function admitCounter() {
  const seen = new Set<string>();
  const stores: string[] = [];
  let calls = 0;
  const noop = (): void => undefined;
  const obs: DeliveryObserver = {
    facts: noop,
    sections: noop,
    filtered: noop,
    qualityDropped: noop,
    disabled: noop,
    offer: noop,
    reject: noop,
    dropMissing: noop,
    gated: noop,
    selected: noop,
    queried: noop,
    traced: noop,
    watchAdmit: (admit) => (e: MemoryEntry) => {
      calls++;
      seen.add(e.id);
      stores.push(e.content.split(' ')[0] ?? '');
      return admit(e);
    },
  };
  return { obs, seen, stores, calls: () => calls };
}

let local = '';
let global = '';
// Built per call: the reach is probed against whatever HIPPO_HOME the test stubbed just before.
const ctxNow = (): FullContext => apiCtx(local, 'default', adminActor('test'));

// Seeds real stores, and a runner's disk sets how long that takes.
beforeAll(() => {
  local = makeRoot('ctx-window-local');
  global = makeRoot('ctx-window-global');
  // Every row matches the query; all but the last OWN_ROWS come from another project.
  fill(local, ROWS, 'local', (i) => (i >= ROWS - OWN_ROWS ? 'proj' : 'other'));
  fill(global, GLOBAL_ROWS, 'global', () => '');
}, 30_000);

afterAll(() => {
  rmSync(local, { recursive: true, force: true });
  rmSync(global, { recursive: true, force: true });
});

describe('contextGet with a query reads the FTS candidate window', () => {
  it('ranks at most the window from a local store of many windows', async () => {
    vi.stubEnv('HIPPO_HOME', join(local, 'no-global'));
    const counter = admitCounter();
    const result = await contextGet(ctxNow(), { q: QUERY, currentProject: '', deliveryObserver: counter.obs });

    expectBudgetFilled(result.entries.length);
    expect(counter.calls()).toBe(DEFAULT_SEARCH_CANDIDATE_LIMIT);
    for (const r of result.entries) expect(counter.seen.has(r.entry.id)).toBe(true);
  });

  it('ranks at most one window per store when the global store exists', async () => {
    vi.stubEnv('HIPPO_HOME', global);
    const counter = admitCounter();
    const result = await contextGet(ctxNow(), { q: QUERY, currentProject: '', deliveryObserver: counter.obs });

    // Both stores hold more matches than the window, so each fills it exactly.
    expectBudgetFilled(result.entries.length);
    expect(counter.calls()).toBe(2 * DEFAULT_SEARCH_CANDIDATE_LIMIT);
    for (const r of result.entries) expect(counter.seen.has(r.entry.id)).toBe(true);
  });

  it('books the local window before the global one when the global store answers first', async () => {
    vi.stubEnv('HIPPO_HOME', global);
    const counter = admitCounter();
    const ctx = ctxNow();
    const slowLocal = {
      ...ctx.store,
      searchRecallEntries: async (...args: Parameters<typeof ctx.store.searchRecallEntries>) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return ctx.store.searchRecallEntries(...args);
      },
    };
    await contextGet({ ...ctx, store: slowLocal }, { q: QUERY, currentProject: '', deliveryObserver: counter.obs });

    const firstGlobal = counter.stores.indexOf('global');
    expect([firstGlobal, counter.stores.lastIndexOf('local')]).toEqual([
      DEFAULT_SEARCH_CANDIDATE_LIMIT,
      DEFAULT_SEARCH_CANDIDATE_LIMIT - 1,
    ]);
  });

  it("keeps other projects out of the window, so they cannot crowd out this project's rows", async () => {
    vi.stubEnv('HIPPO_HOME', join(local, 'no-global'));
    const counter = admitCounter();
    const result = await contextGet(ctxNow(), {
      q: QUERY,
      currentProject: 'proj',
      budget: 5000,
      deliveryObserver: counter.obs,
    });

    expect(result.entries).toHaveLength(OWN_ROWS);
    expect(result.entries.every((r) => r.entry.originProject === 'proj')).toBe(true);
    expect(counter.calls()).toBe(OWN_ROWS);
  });
});

describe('contextGet with a query labels each result local or global', () => {
  const INDEX_READ = 'SELECT id, created, last_retrieved, strength, layer, tags_json, pinned FROM memories';

  it('reads no index of the local store to do it', async () => {
    vi.stubEnv('HIPPO_HOME', global);
    const { result, statements, rowsRead } = await recordStatementsAsync(() =>
      contextGet(ctxNow(), { q: QUERY, currentProject: '' }),
    );

    expectBudgetFilled(result.entries.length);
    expect(countMatching(statements, INDEX_READ)).toBe(0);
    // Two windows and their neighbours read far fewer rows than the local store alone holds.
    expect(rowsRead).toBeLessThan(ROWS);
  });

  it('labels a global hit local when sync left a copy outside the local window, and global when it did not', async () => {
    const small = makeRoot('ctx-window-small-global');
    // Long rows rank under the short local matches, so the local window leaves the copy out.
    const padded = (label: string): MemoryEntry =>
      createMemory(`${label} about the deploy step ${'filler '.repeat(60)}`);
    const synced = padded('synced quokka note');
    let copied = false;
    try {
      const globalOnly = padded('unsynced wombat note');
      fill(small, 0, 'none', () => '');
      const db = openHippoDb(small);
      try {
        writeEntryDbOnly(db, synced);
        writeEntryDbOnly(db, globalOnly);
      } finally {
        closeHippoDb(db);
      }
      const localDb = openHippoDb(local);
      try {
        writeEntryDbOnly(localDb, synced);
        copied = true;
      } finally {
        closeHippoDb(localDb);
      }
      vi.stubEnv('HIPPO_HOME', small);
      const counter = admitCounter();
      const result = await contextGet(ctxNow(), {
        q: QUERY,
        currentProject: '',
        budget: 1_000_000,
        deliveryObserver: counter.obs,
      });

      const labels = new Map(result.entries.map((r) => [r.entry.id, r.isGlobal]));
      expect(labels.get(synced.id)).toBe(false);
      expect(labels.get(globalOnly.id)).toBe(true);
    } finally {
      try {
        if (copied) await forget(ctxNow(), synced.id);
      } finally {
        removeDir(small);
      }
    }
  });
});

describe('the Memory state line of a contextGet with a query', () => {
  it('counts every row the read may show, however few rows the query matched or the budget chose', async () => {
    vi.stubEnv('HIPPO_HOME', global);
    const seeded = { '': ROWS + GLOBAL_ROWS, proj: OWN_ROWS + GLOBAL_ROWS };
    const gen = both(pick(['', 'proj'] as const), int(ROWS - OWN_ROWS, ROWS - 1));
    await forAll(0x7272, 2, gen, async ([currentProject, own]) => {
      const queries = [QUERY, String(own)];
      const totals = [];
      const seen = [];
      for (const q of queries) {
        const result = await contextGet(ctxNow(), { q, currentProject });
        const total = result.ambientState?.totalMemories ?? 0;
        totals.push(total);
        const counts = total === seeded[currentProject] ? 'every seeded row' : `${total} rows`;
        seen.push({ q, shown: result.entries.length > 0, counts });
      }
      expect({ seen, sameTotal: new Set(totals).size === 1 }).toEqual({
        seen: queries.map((q) => ({ q, shown: true, counts: 'every seeded row' })),
        sameTotal: true,
      });
    });
  });
});

it("finds this project's near note though other projects hold more near notes than the arm reads", async () => {
  const embeddings = await startHashedEmbeddings();
  try {
    vi.stubEnv('OPENAI_API_KEY', 'test-key-not-secret');
    const provider = { provider: 'openai', model: 'hashed-16', apiBaseUrl: embeddings.url };
    const root = makeRoot('near-note', { config: { embeddings: provider } });
    const row = (content: string, originProject: string) => ({ ...createMemory(content), originProject });
    const near = row('rollout happens from our release branch', 'proj-a');
    // One word match of this project's own, so the word search does not fall back to its recent rows.
    const own = [near, row('production logs live in the cellar', 'proj-a')];
    const others = Array.from({ length: VECTOR_CANDIDATE_LIMIT + 5 }, (_, i) =>
      row(`ship to production ${i}`, 'proj-b'),
    );
    writeEntriesTogether(root, [...own, ...others]);
    await embedAll(localIndex(root));
    const ctx = apiCtx(root, 'default', adminActor('cli'));
    const shown = await contextGet(ctx, { q: 'ship to production', currentProject: 'proj-a' });
    expect(shown.entries.map((e) => e.entry.id)).toContain(near.id);
  } finally {
    await embeddings.close();
  }
});
