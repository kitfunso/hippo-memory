// Supersede hands the old row's origin and session to its replacement, so a project row stays in its project.
// Real SQLite stores in tmp dirs, no mocks.
import type { FullContext } from '../_helpers/api-ctx.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RequestStores } from '../../src/db/index.js';
import { createMemory } from '../../src/entry/memory.js';
import { createSuccessor, Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { supersede } from '../../src/api/index.js';
import { readEntryIn, writeEntryIn } from '../../src/store/sqlite/fixtures.js';
import { storeFilesOf } from '../../src/store/sqlite/runtime/handles.js';
import { apiCtx, onSession } from '../_helpers/api-ctx.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { writeEntry, readEntry } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';
import { evalNow } from '../../src/infra/eval-switches.js';
import { both, forAll, pick } from '../_helpers/property.js';

let tmpRoot: string;
let projectStore: string;
let globalStore: string;

const ctxFor = (hippoRoot: string): FullContext =>
  apiCtx(hippoRoot, 'default', { subject: 'supersede-provenance-test', role: 'admin' });

function seed(root: string, content: string, extra: Partial<MemoryEntry> = {}): MemoryEntry {
  const entry = { ...createMemory(content, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }), ...extra };
  writeEntry(root, entry);
  return entry;
}

beforeEach(() => {
  tmpRoot = makeRoot('supersede-provenance', { init: false });
  projectStore = join(tmpRoot, 'proj', '.hippo');
  globalStore = join(tmpRoot, 'global');
  mkdirSync(projectStore, { recursive: true });
  mkdirSync(globalStore, { recursive: true });
  initTestStore(projectStore);
  initTestStore(globalStore);
  vi.stubEnv('HIPPO_HOME', globalStore);
});

afterEach(() => {
  vi.unstubAllEnvs();
  removeDir(tmpRoot);
});

describe('supersede keeps provenance', () => {
  it('keeps a project row in its project when it is superseded in the global store', async () => {
    const old = seed(globalStore, 'the billing service retries a failed charge three times before it pages', {
      originProject: 'proj-a',
      sourceSessionId: 'sess-old',
    });

    const { newId } = await supersede(
      ctxFor(globalStore),
      old.id,
      'the billing service retries a failed charge five times before it pages',
    );

    const next = readEntry(globalStore, newId);
    expect(next?.originProject).toBe('proj-a');
    expect(next?.sourceSessionId).toBe('sess-old');
    expect(readEntry(globalStore, old.id)?.supersededBy).toBe(newId);
  });

  it('keeps a user-global row user-global in a project store', async () => {
    const old = seed(projectStore, 'the release checklist lives in the wiki under the platform section', {
      originProject: '',
    });

    const { newId } = await supersede(
      ctxFor(projectStore),
      old.id,
      'the release checklist lives in the wiki under the delivery section',
    );

    const next = readEntry(projectStore, newId);
    expect(next?.originProject).toBe('');
    expect(next?.sourceSessionId).toBeNull();
  });

  it('lets the store stamp the origin of a legacy row that has none', async () => {
    const old = seed(projectStore, 'the nightly export job writes its files to the shared archive bucket', {
      originProject: null,
    });
    expect(readEntry(projectStore, old.id)?.originProject).toBeNull();

    const { newId } = await supersede(
      ctxFor(projectStore),
      old.id,
      'the nightly export job writes its files to the cold archive bucket',
    );

    expect(readEntry(projectStore, newId)?.originProject).toBe('proj');
  });

  it('preserves provenance across arbitrary superseded entries', async () => {
    let seq = 0;
    const flavours: readonly ('global' | 'project' | 'shared')[] = ['global', 'project', 'shared'];
    const origins: readonly (string | null)[] = ['proj-a', 'proj-b', '', 'acme/api', null];
    const sessions: readonly (string | null)[] = [null, 'sess-1', 'sess-xyz'];
    const layers: readonly Layer[] = [Layer.Episodic, Layer.Semantic];
    const tagChoices: readonly string[][] = [['alpha'], ['deploy', 'db'], []];
    const sources: readonly string[] = ['cli', 'compaction:s1', 'mcp'];
    const scopes: readonly (string | null)[] = [null, 'team:eng', 'slack:private:C1'];
    const owners: readonly (string | null)[] = [null, 'user:u1'];
    const leadIns: readonly (string | null)[] = [null, 'prior note'];
    const gen = both(
      both(pick(flavours), both(pick(origins), pick(sessions))),
      both(
        both(pick(layers), pick(tagChoices)),
        both(both(pick([true, false]), pick(sources)), both(pick(scopes), both(pick(owners), pick(leadIns)))),
      ),
    );
    await forAll(
      80,
      18,
      gen,
      async ([
        [flavour, [originProject, sourceSessionId]],
        [[layer, tags], [[pinned, source], [scope, [owner, leadIn]]]],
      ]) => {
        const runRoot = makeRoot('supersede-prop', { init: false });
        const storeRoot =
          flavour === 'project'
            ? join(runRoot, 'proj', '.hippo')
            : flavour === 'shared'
              ? join(runRoot, 'shared')
              : join(runRoot, 'global');
        mkdirSync(storeRoot, { recursive: true });
        initTestStore(storeRoot);
        if (flavour === 'shared') {
          writeFileSync(join(storeRoot, 'config.json'), JSON.stringify({ sharedStore: true }), 'utf8');
        }
        const session = new RequestStores();
        const files = storeFilesOf(storeRoot, { session });
        try {
          const idx = seq++;
          const old = {
            ...createMemory(`provenance seed ${idx} deploy policy`, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }),
            originProject,
            sourceSessionId,
            layer,
            tags: [...tags],
            pinned,
            source,
            scope,
            owner,
            leadIn,
          };
          writeEntryIn(files, old);
          const { newId } = await supersede(
            onSession(ctxFor(storeRoot), session),
            old.id,
            `provenance update ${idx} deploy policy`,
          );
          const next = readEntryIn(files, newId);
          const oldAfter = readEntryIn(files, old.id);
          const fallback = flavour === 'project' ? 'proj' : flavour === 'shared' ? null : '';
          const expectedOrigin = originProject === null ? fallback : originProject;
          const outcome = {
            provenance: next?.originProject === expectedOrigin && next?.sourceSessionId === sourceSessionId,
            fields:
              next?.layer === layer &&
              JSON.stringify(next?.tags) === JSON.stringify(tags) &&
              next?.pinned === pinned &&
              next?.source === source &&
              next?.scope === scope &&
              next?.owner === owner &&
              (next?.leadIn ?? null) === leadIn &&
              oldAfter?.supersededBy === newId,
          };
          expect(outcome).toEqual({ provenance: true, fields: true });
        } finally {
          session.close();
          removeDir(runRoot);
        }
      },
    );
  });
});

describe('createSuccessor', () => {
  const opts = { tenantId: 'default', baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS };
  const oldRow = (extra: Partial<MemoryEntry> = {}): MemoryEntry => ({
    ...createMemory('the deploy pipeline signs every artifact before upload', {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      layer: Layer.Semantic,
      tags: ['deploy', 'signing'],
      pinned: true,
      source: 'compaction:sess-old',
      scope: 'project:billing',
    }),
    sourceSessionId: 'sess-old',
    originProject: 'proj-a',
    ...extra,
  });

  it('keeps source, scope, session and origin, and defaults layer, tags and pin to the old row', () => {
    const old = oldRow();

    const next = createSuccessor(
      old,
      'the deploy pipeline signs and scans every artifact before upload',
      opts,
      new Date(),
    );

    expect(next.id).not.toBe(old.id);
    expect(next.content).toBe('the deploy pipeline signs and scans every artifact before upload');
    expect(next.source).toBe('compaction:sess-old');
    expect(next.scope).toBe('project:billing');
    expect(next.sourceSessionId).toBe('sess-old');
    expect(next.originProject).toBe('proj-a');
    expect(next.layer).toBe(Layer.Semantic);
    expect(next.tags).toEqual(['deploy', 'signing']);
    expect(next.tags).not.toBe(old.tags);
    expect(next.pinned).toBe(true);
    expect(next.confidence).toBe('verified');
    expect(next.supersededBy).toBeNull();
  });

  it('keeps a user-global origin', () => {
    expect(
      createSuccessor(oldRow({ originProject: '' }), 'the deploy pipeline now signs twice', opts, evalNow())
        .originProject,
    ).toBe('');
  });

  it('leaves a legacy null or unset origin unset so the store stamps it', () => {
    expect(
      createSuccessor(oldRow({ originProject: null }), 'the deploy pipeline now signs twice', opts, evalNow())
        .originProject,
    ).toBeUndefined();
    expect(
      createSuccessor(oldRow({ originProject: undefined }), 'the deploy pipeline now signs twice', opts, evalNow())
        .originProject,
    ).toBeUndefined();
  });

  it('lets layer, tags and pinned overrides win, including an empty tag list and pinned false', () => {
    const next = createSuccessor(
      oldRow(),
      'the deploy pipeline now signs twice',
      {
        ...opts,
        layer: Layer.Episodic,
        tags: [],
        pinned: false,
      },
      new Date(),
    );

    expect(next.layer).toBe(Layer.Episodic);
    expect(next.tags).toEqual([]);
    expect(next.pinned).toBe(false);
    expect(next.sourceSessionId).toBe('sess-old');
    expect(next.originProject).toBe('proj-a');
  });

  it('takes the tenant from the options', () => {
    expect(
      createSuccessor(oldRow(), 'the deploy pipeline now signs twice', { ...opts, tenantId: 'tenant-b' }, evalNow())
        .tenantId,
    ).toBe('tenant-b');
  });
});
