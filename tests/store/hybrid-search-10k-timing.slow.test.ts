// One hybrid recall over a 10k-row store with 384-dim vectors does a bounded amount of work; prints the measured time.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createMemory } from '../../src/entry/memory.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { saveStoredEmbeddingModel } from '../../src/store/sqlite/vectors/vector-index.js';
import { resolveEmbeddingProvider } from '../../src/infra/embedding-provider.js';
import { searchBothHybrid } from '../../src/domain/sharing/search-both.js';
import { countMatching, peakRowsRead, recordStatementsAsync } from '../_helpers/count-statements.js';
import { loadConfig } from '../../src/host/config-file.js';
import { sharingStores } from '../_helpers/sharing-stores.js';
import { makeRoot } from '../_helpers/make-root.js';
import { SCAN_PAGE_ROWS } from '../_helpers/vector-rows.js';
import { saveEmbeddingIndex } from '../_helpers/root-forms.js';
import { handlesOf } from '../../src/store/sqlite/runtime/handles.js';
import { writeEntryDbOnly } from '../../src/store/sqlite/entries/entry-writes.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { evalNow } from '../../src/infra/eval-switches.js';
import { restubBeforeEach } from '../_helpers/restub-before-each.js';

afterAll(() => {
  vi.unstubAllEnvs();
});

const ROWS = 10_000;
const FEWER_ROWS = ROWS / 10;
const DIM = 384;
// Ten times the rows may read ten times the rows, and no more.
const MAX_GROWTH = ROWS / FEWER_ROWS;
// The scan's one statement per page of vectors; no other statement may grow with the store.
const SCAN = 'FROM memory_vectors v CROSS JOIN memories m';
const scanPages = (rows: number): number => Math.ceil(rows / SCAN_PAGE_ROWS);
// The statements a recall runs and the rows it reads are the same on every runner.
const MAX_ROWS_READ = 13_000;
const MAX_STATEMENTS = 80;

function vector(seed: number): number[] {
  let x = (seed * 2654435761) % 4294967296;
  return Array.from({ length: DIM }, () => {
    x = (x * 1664525 + 1013904223) % 4294967296;
    return x / 4294967296 - 0.5;
  });
}

describe('hybrid recall at 10k rows', () => {
  const config = { embeddings: { provider: 'openai', model: 'text-embedding-3-small' } };
  const home = makeRoot('10k', { config });
  const fewer = makeRoot('1k', { config });
  const global = makeRoot('10k-global');
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  const recall = (store: string): ReturnType<typeof searchBothHybrid> =>
    searchBothHybrid('deploy pipeline', ...sharingStores(store, global), {
      now: evalNow(),
      embedderFor: resolveEmbeddingProvider,
      budget: 4000,
      tenantId: 'default',
      recallScope: {},
      scope: null,
    });
  const recallOnce = (): ReturnType<typeof searchBothHybrid> => recall(home);

  function seed(store: string, rows: number): void {
    const entries = Array.from({ length: rows }, (_, i) =>
      createMemory(`note ${i} about ${i % 50 === 0 ? 'deploy pipeline' : 'topic'} ${i % 97}`, {
        tenantId: 'default',
        baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      }),
    );
    // Rows only: recall reads no markdown mirror, and off a RAM disk writing 11k of them was most of the seed's time.
    const db = openHippoDb(store);
    try {
      db.exec('BEGIN');
      for (const entry of entries) writeEntryDbOnly(db, entry);
      db.exec('COMMIT');
    } finally {
      closeHippoDb(db);
    }
    saveEmbeddingIndex(store, Object.fromEntries(entries.map((e, i) => [e.id, vector(i + 1)])));
  }

  // Three times the measured seed of 11k rows and their 384-dim vectors.
  beforeAll(() => {
    seed(home, ROWS);
    seed(fewer, FEWER_ROWS);
    vi.stubEnv('OPENAI_API_KEY', 'sk-test');
    for (const store of [home, fewer]) {
      saveStoredEmbeddingModel(handlesOf(store).on, resolveEmbeddingProvider(loadConfig(store).embeddings).id);
    }
    const queryVector = vector(7);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ data: [{ embedding: queryVector }] }), { status: 200 })),
    );
  });

  restubBeforeEach('OPENAI_API_KEY');

  // Each case scans every stored 384-dim vector, which a shared CI runner takes seconds over.
  it('a recall over ten times the rows runs only its extra scan pages more and reads at most ten times the rows', async () => {
    let t0 = performance.now();
    const atRows = await recordStatementsAsync(() => recall(home));
    const msAtRows = performance.now() - t0;
    t0 = performance.now();
    const atFewer = await recordStatementsAsync(() => recall(fewer));
    console.log(
      `hybrid recall: ${msAtRows.toFixed(0)} ms at ${ROWS} rows, ${(performance.now() - t0).toFixed(1)} ms at ${FEWER_ROWS} (printed, not asserted)`,
    );
    // The 20 rows that name the query plus the 50 nearest vectors, none of them shared, all inside the budget.
    expect(atFewer.result).toHaveLength(70);
    // Both recalls ran their vector scan, a page per statement, so the two counts compare like with like.
    expect(countMatching(atFewer.statements, SCAN)).toBe(scanPages(FEWER_ROWS));
    expect(countMatching(atRows.statements, SCAN)).toBe(scanPages(ROWS));
    // A query per row scored grows the statements with the store; a page of vectors per statement grows them by 1/1024.
    expect(atRows.statements.length - atFewer.statements.length).toBeLessThanOrEqual(
      scanPages(ROWS) - scanPages(FEWER_ROWS),
    );
    expect(atRows.rowsRead).toBeLessThanOrEqual(MAX_GROWTH * atFewer.rowsRead);
  });

  it('one recall holds at most a page of vectors at a time and reads few other rows', async () => {
    const { result, statements, rowsRead, reads } = await recordStatementsAsync(recallOnce);
    // The 200 rows that name the query plus the 50 nearest vectors, less row 2500, which is both.
    expect(result).toHaveLength(249);
    // The scan ran, a page per statement, so the ceilings below measure a recall that scored every vector.
    expect(countMatching(statements, SCAN)).toBe(scanPages(ROWS));
    expect(peakRowsRead(reads, SCAN)).toBeLessThanOrEqual(SCAN_PAGE_ROWS);
    // About 1.3 times what one recall does; a second vector scan or a whole-store load of memories passes it.
    expect(rowsRead).toBeLessThanOrEqual(MAX_ROWS_READ);
    expect(statements.length).toBeLessThanOrEqual(MAX_STATEMENTS);
  });
});
