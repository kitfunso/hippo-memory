// Superseded rows must not use up the recall candidate window, and a superseded
// summary must never stand in for its children in recall overflow or assemble.
import type { FullContext } from '../_helpers/api-ctx.js';
import { afterEach, describe, expect, it } from 'vitest';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { listRecallEntriesInFolder } from '../../src/store/sqlite/fixtures.js';
import { assemble, retrieve, supersede } from '../../src/api/index.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { both, forAll, int, pick } from '../_helpers/property.js';

const roots: string[] = [];

function newRoot(): string {
  const root = makeRoot('superseded-window');
  roots.push(root);
  return root;
}

const ctxFor = (hippoRoot: string): FullContext =>
  apiCtx(hippoRoot, 'default', { subject: 'superseded-window-test', role: 'admin' });

afterEach(() => {
  for (const r of roots.splice(0)) removeDir(r);
});
const { writeEntry, apiCtx } = sessionPerTest();

function seedVersions(root: string, oldCreatedFirst: boolean) {
  const [early, late] = ['2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'];
  const current = { ...createMemory('deploy on friday'), created: oldCreatedFirst ? late : early };
  const old = {
    ...createMemory('deploy deploy deploy on monday'),
    created: oldCreatedFirst ? early : late,
    supersededBy: current.id,
  };
  writeEntry(root, current);
  writeEntry(root, old);
  return { current, old };
}

function summaryWithChildren(
  root: string,
  childText: string,
  leafOptions: Parameters<typeof createMemory>[1],
): MemoryEntry {
  const summary = createMemory('a rollup of three older rows', {
    layer: Layer.Semantic,
    confidence: 'inferred',
    dagLevel: 2,
    tags: ['dag-summary'],
  });
  writeEntry(root, summary);
  for (let i = 0; i < 3; i++) {
    const leaf = createMemory(`${childText} ${i}`, {
      ...leafOptions,
      layer: Layer.Buffer,
      dagLevel: 1,
      dagParentId: summary.id,
    });
    writeEntry(root, { ...leaf, created: `2026-01-1${i}T00:00:00.000Z` });
  }
  return summary;
}

const LOADER_PATHS: Array<[string, string, boolean]> = [
  ['FTS', 'deploy', false],
  ['LIKE', 'deplo', false],
  ['empty-query', '', true],
  ['no-match fallback', 'zebra', true],
];

describe('the recall candidate window drops superseded rows before its LIMIT', () => {
  it.each(LOADER_PATHS)('%s path', (_path, query, oldCreatedFirst) => {
    const root = newRoot();
    const { current, old } = seedVersions(root, oldCreatedFirst);
    const windowIds = (includeSuperseded: boolean): string[] =>
      listRecallEntriesInFolder(root, query, { limit: 1, tenantId: 'default', includeSuperseded }).map((e) => e.id);

    expect(windowIds(true)).toEqual([old.id]);
    expect(windowIds(false)).toEqual([current.id]);
  });

  it('api.recall finds the current version when an old one outranks it', async () => {
    const root = newRoot();
    const { current } = seedVersions(root, false);

    expect(
      (await retrieve(ctxFor(root), { query: 'deploy', window: { limit: 1, scorerWindow: 1 } })).results.map(
        (r) => r.id,
      ),
    ).toEqual([current.id]);
  });

  it('arbitrary superseded counts never crowd current rows out of the candidate window', async () => {
    const queries: readonly string[] = ['deploy', 'deplo', 'de', '', 'zebra'];
    const gen = both(int(1, 5), both(int(1, 3), pick(queries)));
    await forAll(90, 12, gen, async ([supersededCount, [liveCount, query]]) => {
      const root = newRoot();
      const oldFirst = query === '' || query === 'zebra';
      const currentRows: MemoryEntry[] = [];
      const supersededRows: MemoryEntry[] = [];

      for (let i = 0; i < liveCount; i++) {
        const day = String((oldFirst ? 20 : 1) + i).padStart(2, '0');
        currentRows.push({
          ...createMemory(`deploy current note ${i}`),
          created: `2026-01-${day}T00:00:00.000Z`,
        });
      }
      for (let i = 0; i < supersededCount; i++) {
        const day = String((oldFirst ? 1 : 20) + i).padStart(2, '0');
        supersededRows.push({
          ...createMemory(`deploy deploy deploy stale note ${i}`),
          created: `2026-01-${day}T00:00:00.000Z`,
          supersededBy: currentRows[0]!.id,
        });
      }

      const ordered = oldFirst ? [...supersededRows, ...currentRows] : [...currentRows, ...supersededRows];
      for (const entry of ordered) {
        writeEntry(root, entry);
      }

      const currentIds = currentRows.map((e) => e.id).sort();
      const got = listRecallEntriesInFolder(root, query, {
        limit: liveCount,
        tenantId: 'default',
        includeSuperseded: false,
      }).map((e) => e.id);
      expect(got.sort()).toEqual(currentIds);

      if (query === 'deploy') {
        const retrieved = await retrieve(ctxFor(root), {
          query,
          window: { limit: liveCount, scorerWindow: liveCount },
        });
        expect(retrieved.results.map((r) => r.id).sort()).toEqual(currentIds);
      }
    });
  });
});

describe('a superseded summary never stands in for its children', () => {
  it('in recall overflow', async () => {
    const root = newRoot();
    const summary = summaryWithChildren(root, 'invoice detail', {});
    const summaryIds = async (): Promise<string[]> =>
      (await retrieve(ctxFor(root), { query: 'invoice detail', window: { limit: 1 } })).results
        .filter((r) => r.isSummary)
        .map((r) => r.id);

    expect(await summaryIds()).toEqual([summary.id]);
    await supersede(ctxFor(root), summary.id, 'billing rollup, revised');
    expect(await summaryIds()).toEqual([]);
  });

  it('in assemble', async () => {
    const root = newRoot();
    const summary = summaryWithChildren(root, 'older detail', { kind: 'raw', sourceSessionId: 'sess-s' });
    const summaryIds = async (): Promise<string[]> =>
      (await assemble(ctxFor(root), 'sess-s', { freshTailCount: 1, budget: 100000 })).items
        .filter((it) => it.isSummary)
        .map((it) => it.id);

    expect(await summaryIds()).toEqual([summary.id]);
    await supersede(ctxFor(root), summary.id, 'session rollup, revised');
    expect(await summaryIds()).toEqual([]);
  });
});
