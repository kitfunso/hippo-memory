// Superseded rows must not use up the recall candidate window, and a superseded
// summary must never stand in for its children in recall overflow or assemble.
import type { FullContext } from '../_helpers/api-ctx.js';
import { afterEach, describe, expect, it } from 'vitest';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { listRecallEntriesInFolder } from '../../src/store/sqlite/fixtures.js';
import { join } from 'node:path';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { assemble, retrieve, supersede } from '../../src/api/index.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { both, forAll, int, pick } from '../_helpers/property.js';
import { batchWriteAndDeleteInFolder, writeEntriesTogether } from '../_helpers/root-forms.js';
import { RECALL_RECORDING } from '../../src/api/recall/finish.js';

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

it('recall as of a date after a replacement leaves the old text out, though the new one has other words', async () => {
  const home = makeRoot('as-of-replaced', { init: false });
  const env = { ...process.env, HIPPO_HOME: join(home, 'global'), HIPPO_SKIP_AUTO_INTEGRATIONS: '1' };
  const hippo = async (...args: string[]) => (await runCliAs(args, { cwd: home, env })).stdout;
  await hippo('init', '--no-hooks', '--no-schedule', '--no-learn');
  const id = /mem_\w+/.exec(await hippo('remember', 'The queue runs on RabbitMQ'))?.[0] ?? '';
  expect(await hippo('recall', 'rabbitmq', '--as-of', '2100-01-01')).toContain('RabbitMQ');
  await hippo('supersede', id, 'Messages now go through Kafka');
  expect(await hippo('recall', 'rabbitmq', '--as-of', '2100-01-01')).not.toContain('RabbitMQ');
});

it.each([
  ['UTC', '2026-03-01T12:00:00.000Z'],
  // The evening of 1 March in New York.
  ['America/New_York', '2026-03-02T01:00:00.000Z'],
])('recall as of a plain date holds what was saved on that day in %s', async (TZ, HIPPO_FAKE_NOW) => {
  const home = makeRoot('as-of-day', { init: false });
  const env = {
    ...process.env,
    HIPPO_HOME: join(home, 'global'),
    HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
    HIPPO_FAKE_NOW,
    TZ,
  };
  const hippo = async (...args: string[]) => (await runCliAs(args, { cwd: home, env })).stdout;
  await hippo('init', '--no-hooks', '--no-schedule', '--no-learn');
  await hippo('remember', 'deploys use helm charts');
  expect(await hippo('recall', 'helm', '--as-of', '2026-03-01')).toContain('helm charts');
  expect(await hippo('recall', 'helm', '--as-of', '2026-02-28')).not.toContain('helm charts');
});

it('of a note and a fact taken out of it, recall shows the one that matches better', async () => {
  const root = newRoot();
  const note = createMemory('Alice moved the orders database to Postgres 16 and set the pool limit to 40');
  const fact = { ...createMemory('Alice works on the orders team', { layer: Layer.Semantic }), extractedFrom: note.id };
  writeEntriesTogether(root, [note, fact]);
  const shown = async (query: string) =>
    (await retrieve(ctxFor(root), { query, mode: 'hybrid', window: { limit: 1 } })).results[0]?.id;
  expect(await shown('orders pool limit')).toBe(note.id);
  expect(await shown('orders team')).toBe(fact.id);
});

it('recall --layer finds its match under a budget that rows of other layers would use up', async () => {
  const { base: cwd, root } = makeStore('layer-budget');
  const env = { ...process.env, HIPPO_HOME: makeRoot('layer-budget-global'), HIPPO_SKIP_AUTO_INTEGRATIONS: '1' };
  const agreed = createMemory('the team agreed that every deploy needs a second reviewer', { layer: Layer.Semantic });
  const steps = Array.from({ length: 10 }, (_, i) => createMemory(`deploy deploy deploy step ${i}`));
  writeEntriesTogether(root, [agreed, ...steps]);
  const args = ['recall', 'deploy', '--layer', 'semantic', '--budget', '150'];
  expect((await runCliAs(args, { cwd, env })).stdout).toContain('second reviewer');
});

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
    const windows: readonly number[] = [1, 2, 3, 5, 8];
    const gen = both(pick(windows), both(int(0, 2), both(int(1, 3), pick(queries))));
    const stamp = (minutes: number): string => new Date(Date.UTC(2026, 0, 1) + minutes * 60_000).toISOString();

    const root = newRoot();
    await forAll(90, 16, gen, async ([window, [extra, [live, query]]]) => {
      const oldFirst = query === '' || query === 'zebra';
      const liveCount = Math.min(live, window);
      const supersededCount = window + extra;
      const currentRows: MemoryEntry[] = Array.from({ length: liveCount }, (_, i) => ({
        ...createMemory(`deploy current note ${i}`),
        created: stamp((oldFirst ? supersededCount : 0) + i),
      }));
      const supersededRows: MemoryEntry[] = Array.from({ length: supersededCount }, (_, i) => ({
        ...createMemory(`deploy deploy deploy stale note ${i}`),
        created: stamp((oldFirst ? 0 : liveCount) + i),
        supersededBy: currentRows[0]!.id,
      }));
      let kept = false;
      try {
        writeEntriesTogether(
          root,
          oldFirst ? [...supersededRows, ...currentRows] : [...currentRows, ...supersededRows],
        );

        const currentIds = currentRows.map((e) => e.id).sort();
        const got = listRecallEntriesInFolder(root, query, {
          limit: window,
          tenantId: 'default',
          includeSuperseded: false,
        }).map((e) => e.id);
        kept = got.sort().join() === currentIds.join();
        if (kept && query === 'deploy') {
          const retrieved = await retrieve(ctxFor(root), {
            query,
            window: { limit: window, scorerWindow: window },
          });
          kept =
            retrieved.results
              .map((r) => r.id)
              .sort()
              .join() === currentIds.join();
        }
      } finally {
        batchWriteAndDeleteInFolder(
          root,
          [],
          [...currentRows, ...supersededRows].map((e) => e.id),
        );
      }
      expect(kept ? 'current rows kept' : 'current rows crowded out').toBe('current rows kept');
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

describe('an HTTP recall over a superseded chain', () => {
  it('returns only the current version of a fact in every mode and at any limit, however many versions it replaced', async () => {
    const root = newRoot();
    const ctx = ctxFor(root);
    let run = 0;
    await forAll(0x8989, 3, both(int(1, 3), int(2, 6)), async ([versions, drawnLimit]) => {
      const topic = `rollout${run++}`;
      const first = createMemory(`${topic} ${topic} ${topic} ships on monday`);
      writeEntry(root, first);
      let current = first.id;
      for (let i = 0; i < versions; i++) current = (await supersede(ctx, current, `${topic} ships on day ${i}`)).newId;
      const seen = [];
      const expected = [];
      for (const mode of ['bm25', 'hybrid'] as const) {
        for (const limit of [1, drawnLimit]) {
          const result = await retrieve(ctx, {
            query: topic,
            window: { limit },
            mode,
            trace: { recordAs: RECALL_RECORDING.http },
          });
          seen.push({ mode, limit, ids: result.results.map((r) => r.id) });
          expected.push({ mode, limit, ids: [current] });
        }
      }
      expect(seen).toEqual(expected);
    });
  });
});
