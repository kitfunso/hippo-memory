// A model change reindexes inline at 256 rows and leaves the rebuild to `hippo embed` at 257, on a real SQLite store.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isJsonObject, type JsonValue } from '../../src/base/util/json.js';
import { createMemory } from '../../src/entry/memory.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { embedMemoryInto } from '../../src/domain/search/embed-memories.js';
import { embeddingIndexIdentity } from '../../src/base/embeddings/index-identity.js';
import { saveStoredEmbeddingModel } from '../../src/store/sqlite/vectors/vector-index.js';
import { localIndex } from '../_helpers/cli-stores.js';
import { makeRoot } from '../_helpers/make-root.js';
import { saveStoredVectors, batchWriteAndDeleteInFolder } from '../_helpers/root-forms.js';
import { handlesOf } from '../_helpers/env-global-opens.js';
import { forAll, int } from '../_helpers/property.js';

const KEY_ENV = 'OPENAI_API_KEY';
let root: string;

function newRoot(): void {
  root = makeRoot('inline-reindex');
  fs.writeFileSync(
    path.join(root, 'config.json'),
    JSON.stringify({ embeddings: { provider: 'openai', model: 'new-m' } }),
    'utf8',
  );
}

beforeEach(() => {
  newRoot();
  vi.stubEnv(KEY_ENV, ['sk', 'test'].join('-'));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string | URL, init?: RequestInit) => {
      // SAFETY: the stub only receives the embeddings request body, which is JSON.
      const body = JSON.parse(String(init?.body)) as JsonValue;
      const input = isJsonObject(body) && Array.isArray(body.input) ? body.input : [];
      return new Response(JSON.stringify({ data: input.map((_text, index) => ({ index, embedding: [1, 0] })) }));
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function seed(rows: number): MemoryEntry {
  // One transaction: a write per row timed out on the Windows runner at 257 rows.
  const entries = Array.from({ length: rows }, (_row, i) =>
    createMemory(`inline reindex boundary row ${i}`, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }),
  );
  batchWriteAndDeleteInFolder(root, entries, []);
  const last = entries[rows - 1]!;
  saveStoredVectors(root, [[last.id, [0, 1]]], embeddingIndexIdentity('old-m'));
  saveStoredEmbeddingModel(handlesOf(root).on, 'old-m');
  return last;
}

describe('inline reindex row cap', () => {
  it('embeds every row inline up to the cap, and past it asks the model for nothing', async () => {
    const asked = (): number =>
      vi.mocked(fetch).mock.calls.reduce((sum, [, init]) => {
        // SAFETY: the stub only receives the embeddings request body, which is JSON.
        const body = JSON.parse(String(init?.body)) as JsonValue;
        return sum + (isJsonObject(body) && Array.isArray(body.input) ? body.input.length : 0);
      }, 0);
    await forAll(0x5305, 1, int(1, 16), async (inside) => {
      for (const rows of [inside, 256, 257]) {
        newRoot();
        const before = asked();
        const outcome = await embedMemoryInto(localIndex(root), seed(rows));
        expect({ rows, outcome, embedded: asked() - before }).toEqual(
          rows <= 256 ? { rows, outcome: 'indexed', embedded: rows } : { rows, outcome: 'failed', embedded: 0 },
        );
      }
    });
  });
});
