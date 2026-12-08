// A store from before schema v52 keeps its embeddings.json vectors: they move into memory_vectors once and the file stays as a backup.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createMemory } from '../../src/entry/memory.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import {
  openHippoDb,
  type DatabaseSyncLike,
  closeHippoDb,
  getMeta,
  setMeta,
  getSchemaVersion,
  getCurrentSchemaVersion,
} from '../../src/db/index.js';
import { embeddingInputText } from '../../src/base/embeddings/index-identity.js';
import { saveStoredEmbeddingModel } from '../../src/store/sqlite/vectors/vector-index.js';
import { embedAll } from '../../src/domain/search/embed-memories.js';
import type { EmbeddingProvider } from '../../src/base/ports/embedder.js';
import { decodeVector, deleteOrphanVectors, encodeVector } from '../../src/db/vector-store.js';
import { rankVectorRows, topVectorMatches, type VectorMatch, type VectorRow } from '../../src/db/vector-match.js';
import { localIndex } from '../_helpers/cli-stores.js';
import { makeRoot } from '../_helpers/make-root.js';
import { arr, both, forAll, int, map } from '../_helpers/property.js';
import { SCAN_PAGE_ROWS } from '../_helpers/vector-rows.js';
import {
  deleteEntry,
  saveEmbeddingIndex,
  writeEntry,
  batchWriteAndDeleteInFolder,
  loadEmbeddingIndex,
} from '../_helpers/root-forms.js';
import { handlesOf } from '../_helpers/env-global-opens.js';

let root: string;

beforeEach(() => {
  root = makeRoot('vec-import');
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function withDb<T>(fn: (db: DatabaseSyncLike) => T): T {
  const db = openHippoDb(root);
  try {
    return fn(db);
  } finally {
    closeHippoDb(db);
  }
}

async function nearest(query: readonly number[], k: number): Promise<VectorMatch[]> {
  const db = openHippoDb(root);
  try {
    return await topVectorMatches(db, { query, k, where: '', params: [] });
  } finally {
    closeHippoDb(db);
  }
}

// Puts the store back to v51: no vectors table, the index still in embeddings.json.
function downgradeToV51(): void {
  withDb((db) => {
    db.exec('DROP TRIGGER IF EXISTS trg_memory_vectors_delete; DROP TABLE IF EXISTS memory_vectors;');
    setMeta(db, 'schema_version', '51');
    db.exec('PRAGMA user_version = 51');
    setMeta(db, 'embedding_model', 'text-embedding-3-small#t2');
  });
}

const backups = (): string[] => fs.readdirSync(root).filter((f) => f.startsWith('embeddings.json.imported-'));
const vectorRows = (): Array<{ memory_id: string; model: string; dim: number }> =>
  // SAFETY: the SELECT names exactly these three columns.
  withDb(
    (db) =>
      db.prepare('SELECT memory_id, model, dim FROM memory_vectors ORDER BY memory_id').all() as Array<{
        memory_id: string;
        model: string;
        dim: number;
      }>,
  );

describe('embeddings.json import at schema v52', () => {
  it('moves every usable vector into the table, keeps the file as a backup, and a second open changes nothing', () => {
    const a = createMemory('alpha note', { tenantId: 'default', baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS });
    const b = createMemory('beta note', { tenantId: 'default', baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS });
    writeEntry(root, a);
    writeEntry(root, b);
    downgradeToV51();
    const raw = JSON.stringify({ [a.id]: [0.5, 0.25], [b.id]: [1, 0], bad: 'x', empty: [], nan: [1, 'y'] });
    fs.writeFileSync(path.join(root, 'embeddings.json'), raw, 'utf8');

    expect(loadEmbeddingIndex(root)).toEqual({ [a.id]: [0.5, 0.25], [b.id]: [1, 0] });
    expect(withDb(getSchemaVersion)).toBe(getCurrentSchemaVersion());
    expect(fs.existsSync(path.join(root, 'embeddings.json'))).toBe(false);
    expect(backups()).toHaveLength(1);
    expect(fs.readFileSync(path.join(root, backups()[0]!), 'utf8')).toBe(raw);
    expect(vectorRows()).toEqual(
      [a.id, b.id].sort().map((id) => ({ memory_id: id, model: 'text-embedding-3-small#t2', dim: 2 })),
    );

    expect(Object.keys(loadEmbeddingIndex(root))).toHaveLength(2);
    expect(backups()).toHaveLength(1);
    expect(withDb((db) => getMeta(db, 'embedding_model'))).toBe('text-embedding-3-small#t2');
  });

  it('a file written later by an older binary imports on the next open', () => {
    const a = createMemory('alpha note', { tenantId: 'default', baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS });
    writeEntry(root, a);
    fs.writeFileSync(path.join(root, 'embeddings.json'), JSON.stringify({ [a.id]: [0, 1] }), 'utf8');

    expect(loadEmbeddingIndex(root)).toEqual({ [a.id]: [0, 1] });
    expect(backups()).toHaveLength(1);
  });

  it('keeps a broken file aside whole, marks the index for a rebuild and keeps every stored vector', async () => {
    const nonIndexes = ['[1, 2]', '"vectors"', '7', 'null', 'true', '{"mem_x": [1, "y"]'];
    const gen = both(
      arr(int(1, 9), 2, 4),
      both(
        int(0, 40),
        map(int(0, nonIndexes.length - 1), (i) => nonIndexes[i]),
      ),
    );
    await forAll(0x7707, 2, gen, async ([vector, [cut, nonIndex]]) => {
      const seen = [];
      const expected = [];
      for (const kind of ['cut', 'not an index'] as const) {
        root = makeRoot('vec-corrupt');
        const a = createMemory('alpha note', { tenantId: 'default', baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS });
        writeEntry(root, a);
        saveEmbeddingIndex(root, { [a.id]: vector });
        const whole = JSON.stringify({ [a.id]: vector });
        const broken = kind === 'cut' ? whole.slice(0, Math.min(cut, whole.length - 1)) : nonIndex;
        fs.writeFileSync(path.join(root, 'embeddings.json'), broken, 'utf8');

        const vectors = loadEmbeddingIndex(root);
        const aside = fs.readdirSync(root).filter((f) => f.startsWith('embeddings.json'));
        seen.push({
          kind,
          vectors,
          aside: aside.map((f) => f.replace(/\.corrupt-.*$/, '.corrupt-*')),
          bytes: aside.map((f) => fs.readFileSync(path.join(root, f), 'utf8')),
          model: withDb((db) => getMeta(db, 'embedding_model')),
        });
        expected.push({
          kind,
          vectors: { [a.id]: vector },
          aside: ['embeddings.json.corrupt-*'],
          bytes: [broken],
          model: 'quarantined-corrupt-index',
        });
      }
      expect(seen).toEqual(expected);
    });
  });
});

describe('memory_vectors upkeep', () => {
  it('deleting a memory drops its vector', () => {
    const a = createMemory('alpha note', { tenantId: 'default', baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS });
    const b = createMemory('beta note', { tenantId: 'default', baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS });
    writeEntry(root, a);
    writeEntry(root, b);
    saveEmbeddingIndex(root, { [a.id]: [1, 0], [b.id]: [0, 1] });

    expect(deleteEntry(root, a.id)).toBe(true);
    expect(Object.keys(loadEmbeddingIndex(root))).toEqual([b.id]);
  });

  it('pruning removes only vectors whose memory is gone', () => {
    const a = createMemory('alpha note', { tenantId: 'default', baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS });
    writeEntry(root, a);
    saveEmbeddingIndex(root, { [a.id]: [1, 0], mem_gone: [0, 1] });

    expect(withDb(deleteOrphanVectors)).toBe(1);
    expect(Object.keys(loadEmbeddingIndex(root))).toEqual([a.id]);
  });

  it('embedAll drops the vector of a memory that is gone and embeds only the memories with none', async () => {
    const a = createMemory('alpha note', { tenantId: 'default', baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS });
    const b = createMemory('beta note', { tenantId: 'default', baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS });
    writeEntry(root, a);
    writeEntry(root, b);
    saveStoredEmbeddingModel(handlesOf(root).on, 'upkeep-test-model');
    saveEmbeddingIndex(root, { [a.id]: [1, 0], mem_gone: [0, 1] });
    const embedded: string[] = [];
    const provider: EmbeddingProvider = {
      kind: 'local',
      model: 'upkeep-test-model',
      id: 'upkeep-test-model',
      isAvailable: () => true,
      embed: async (texts: string[]) => texts.map((t) => (embedded.push(t), [0, 1])),
    };

    expect(await embedAll(localIndex(root), undefined, provider)).toBe(1);

    expect(embedded).toEqual([embeddingInputText(b)]);
    expect(Object.keys(loadEmbeddingIndex(root)).sort()).toEqual([a.id, b.id].sort());
  });

  it('decodes a BLOB that does not start on a 4-byte boundary', () => {
    const enc = encodeVector([1.5, -2]);
    const shifted = new Uint8Array(enc.length + 1);
    shifted.set(enc, 1);
    expect(Array.from(decodeVector(shifted.subarray(1)))).toEqual([1.5, -2]);
  });

  it('decodes an odd-offset Buffer, whose slice is a view and not a copy', () => {
    const enc = encodeVector([1.5, -2]);
    const shifted = Buffer.alloc(enc.length + 1);
    shifted.set(enc, 1);
    expect(Array.from(decodeVector(shifted.subarray(1)))).toEqual([1.5, -2]);
  });

  it('round-trips arbitrary SQLite memory_vectors BLOBs decoded from unaligned Buffer views', async () => {
    const mem = createMemory('aligned vector note', { tenantId: 'default', baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS });
    writeEntry(root, mem);
    const coord = map(int(-1000, 1000), (n) => n / 100);
    const spec = both(arr(coord, 2, 16), int(1, 3));
    await forAll(0x6301, 20, spec, ([vec, shift]) => {
      withDb((db) => db.exec('DELETE FROM memory_vectors'));
      saveEmbeddingIndex(root, { [mem.id]: vec });
      const raw = withDb(
        (db) => db.prepare('SELECT vector FROM memory_vectors WHERE memory_id = ?').get(mem.id)?.vector,
      );
      expect(raw).toBeInstanceOf(Uint8Array);
      if (!(raw instanceof Uint8Array)) throw new Error('expected Uint8Array BLOB');
      const buf = Buffer.alloc(raw.length + shift);
      buf.set(raw, shift);
      const expected = Array.from(new Float32Array(vec));
      expect(Array.from(decodeVector(buf.subarray(shift)))).toEqual(expected);
    });
  });

  it('the nearest-vector scan breaks ties by id and returns nothing for a zero query', async () => {
    const rows = ['c', 'a', 'b'].map((t) =>
      createMemory(`${t} note`, { tenantId: 'default', baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }),
    );
    for (const r of rows) writeEntry(root, r);
    saveEmbeddingIndex(root, Object.fromEntries(rows.map((r) => [r.id, [1, 0]])));
    const ids = rows.map((r) => r.id).sort();

    expect((await nearest([2, 0], 2)).map((m) => m.id)).toEqual(ids.slice(0, 2));
    expect(await nearest([0, 0], 2)).toEqual([]);
    expect(await nearest([1, 0, 0], 2)).toEqual([]);
  });

  it('the nearest-vector scan hands the event loop back part way, and a write on another handle lands meanwhile', async () => {
    // Past one page, so the scan yields between its two reads.
    const rows = Array.from({ length: SCAN_PAGE_ROWS + 100 }, (_, i) =>
      createMemory(`note ${i}`, { tenantId: 'default', baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }),
    );
    batchWriteAndDeleteInFolder(root, rows, []);
    // Row i sits at angle atan(i + 1) from the query, so the nearest three are rows 0, 1 and 2.
    saveEmbeddingIndex(root, Object.fromEntries(rows.map((r, i) => [r.id, [1, i + 1]])));
    const late = createMemory('written while the scan ran', {
      tenantId: 'default',
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
    });
    let wrote = 'the scan never gave up the event loop';
    setImmediate(() => {
      try {
        writeEntry(root, late);
        wrote = 'during the scan';
      } catch (err) {
        wrote = String(err);
      }
    });

    const top = await nearest([1, 0], 3);
    expect(wrote).toBe('during the scan');
    expect(top.map((m) => m.id)).toEqual(rows.slice(0, 3).map((r) => r.id));
  });
});

describe('rankVectorRows, the ranking an add-on store shares with hippo.db', () => {
  const row = (id: string, v: readonly number[]): VectorRow => ({ id, vector: Float32Array.from(v) });

  it('breaks a tie at the cut toward the smaller id, in either row order', () => {
    const rows = [row('b', [1, 0]), row('c', [3, 0]), row('a', [2, 0])];
    expect(rankVectorRows([1, 0], rows, 1).map((m) => m.id)).toEqual(['a']);
    expect(rankVectorRows([1, 0], [...rows].reverse(), 2).map((m) => m.id)).toEqual(['a', 'b']);
  });

  it('skips a zero-norm row and a row of another dim; a zero query, an empty one or k 0 ranks nothing', () => {
    const rows = [row('zero', [0, 0]), row('wide', [0, 1, 0]), row('ok', [0, 1])];
    expect(rankVectorRows([0, 1], rows, 5).map((m) => m.id)).toEqual(['ok']);
    expect([rankVectorRows([0, 0], rows, 5), rankVectorRows([], rows, 5), rankVectorRows([0, 1], rows, 0)]).toEqual([
      [],
      [],
      [],
    ]);
  });

  it('gives the ids and scores topVectorMatches gives on the same stored rows', async () => {
    const vectors = [
      [0.1, 0.7, 0.3],
      [0.3, 0.1, 0.9],
      [0.1000001, 0.7, 0.3],
      [-0.5, 0.2, 0.1],
    ];
    const rows = vectors.map((_, i) =>
      createMemory(`note ${i}`, { tenantId: 'default', baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }),
    );
    for (const r of rows) writeEntry(root, r);
    saveEmbeddingIndex(root, Object.fromEntries(rows.map((r, i) => [r.id, vectors[i]!])));
    const q = [0.12345678901, 0.7, 0.29];
    const stored = Object.entries(loadEmbeddingIndex(root)).map(([id, v]) => row(id, v));
    const sql = await nearest(q, 3);
    expect(sql).toHaveLength(3);
    expect(rankVectorRows(q, stored, 3)).toEqual(sql);
  });
});
