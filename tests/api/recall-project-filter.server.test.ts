// Which rows `GET /v1/memories` and the ranking core keep to one project, over a store that holds rows of several.
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { rankCtxOf, rankRecall } from '../../src/api/recall/pipeline.js';
import { BUDGET_RANKED } from '../../src/api/recall/profiles.js';
import { DEFAULT_PHYSICS_CONFIG } from '../../src/base/rank/physics-config.js';
import { readLocalKey } from '../../src/surface/server/local-key.js';
import { serve, type ServerHandle } from '../../src/server.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { insertEntityAt, insertRelationAt } from '../_helpers/graph-seed.js';
import { makeStore, type MadeStore } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';

const OWN = 'the Friday pack is the claims list';
const OTHER = 'the Friday pack is the menu for the kitchen';
const NONE = 'the Friday pack goes out before noon';

let server: ServerHandle | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
});

function row(root: string, text: string, originProject: string): MemoryEntry {
  // A row of another project stands in a store as a copy that a sync pulled.
  const source = originProject === 'birch' ? 'shared:birch:mem_1' : 'cli';
  const entry = { ...createMemory(text), source, originProject };
  writeEntry(root, entry);
  return entry;
}

/** A store of three rows: its own project's, another's and one of no project. */
function threeRows(shared: boolean): MadeStore & { readonly own: string } {
  const config = { embeddings: { enabled: false }, sharedStore: shared };
  const made = makeStore('recall-project', { config });
  const own = path.basename(made.base).toLowerCase();
  row(made.root, OWN, own);
  row(made.root, OTHER, 'birch');
  row(made.root, NONE, '');
  return { ...made, own };
}

async function recall(root: string, params: Record<string, string>) {
  server ??= await serve({ hippoRoot: root, port: 0 });
  const search = new URLSearchParams({ q: 'Friday pack', ...params });
  const res = await fetch(`${server.url}/v1/memories?${search}`, {
    headers: { authorization: `Bearer ${readLocalKey(root)}` },
  });
  const body = await res.json();
  const texts = body.results.map((r: { content: string }) => r.content).sort();
  return { texts, others: body.otherProjectMatches };
}

describe('GET /v1/memories', () => {
  it('keeps to the project of the store folder, counts the rest and adds it on cross_project', async () => {
    const { root } = threeRows(false);
    expect(await recall(root, {})).toEqual({ texts: [OWN, NONE].sort(), others: 1 });
    const every = { texts: [OWN, OTHER, NONE].sort(), others: undefined };
    expect(await recall(root, { cross_project: '1' })).toEqual(every);
  });

  it('shows a note the folder saved under a name it had before', async () => {
    const { root } = threeRows(false);
    writeEntry(root, { ...createMemory('the Friday pack had a blue cover'), originProject: 'github.com/alder/old' });
    const { texts, others } = await recall(root, {});
    expect(texts).toEqual([OWN, NONE, 'the Friday pack had a blue cover'].sort());
    expect(others).toBe(1);
  });

  it('on a shared store keeps to the project the caller names, and reads the whole store for a caller that names none', async () => {
    const { root, own } = threeRows(true);
    expect((await recall(root, { project: own })).texts).toEqual([OWN, NONE].sort());
    expect((await recall(root, { project: own, cross_project: '1' })).texts).toHaveLength(3);
    expect((await recall(root, {})).texts).toHaveLength(3);
  });
});

describe('the ranking core under a project', () => {
  const rank = (root: string, project: string, graphHops?: { hops: number; maxNeighbors: number }) =>
    rankRecall(
      rankCtxOf(apiCtx(root)),
      {
        query: 'Friday pack',
        budget: 100_000,
        includeSuperseded: false,
        explicitScope: null,
        project: { name: project, legacyName: project },
        countOthers: true,
        usePhysics: false,
        physicsConfig: DEFAULT_PHYSICS_CONFIG,
        multihop: false,
        explain: false,
        graphHops,
      },
      BUDGET_RANKED,
    );

  it('finds its own row behind a full window of another project', async () => {
    const { root, own } = threeRows(false);
    for (let i = 0; i < 250; i++) row(root, `Friday pack Friday pack ${i}`, 'birch');
    const { results, otherProjects } = await rank(root, own);
    expect(results.map((r) => r.entry.content).sort()).toEqual([OWN, NONE].sort());
    expect(otherProjects).toBeGreaterThan(100);
  });

  it('walks the graph to no row of another project', async () => {
    const { root, own } = threeRows(false);
    const [from, mine, theirs] = [
      row(root, 'Friday pack owner', own),
      row(root, 'xyzzy plugh', own),
      row(root, 'frobnicate quux', 'birch'),
    ];
    const [a, b, c] = [from, mine, theirs].map(({ id, content: name }) => ({
      memoryId: parseMemoryId(id),
      entityId: insertEntityAt(root, 'default', { entityType: 'decision', name, memoryId: parseMemoryId(id) }).id,
    }));
    for (const { entityId, memoryId } of [b, c]) {
      const relation = { fromEntityId: entityId, toEntityId: a.entityId, relType: 'supersedes', memoryId } as const;
      insertRelationAt(root, 'default', relation);
    }
    const ids = (await rank(root, own, { hops: 1, maxNeighbors: 10 })).results.map((r) => r.entry.id);
    expect([ids.includes(mine.id), ids.includes(theirs.id)]).toEqual([true, false]);
  });
});
