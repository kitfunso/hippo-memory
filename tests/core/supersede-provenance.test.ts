// Supersede hands the old row's origin and session to its replacement, so a project row stays in its project.
// Real SQLite stores in tmp dirs, no mocks.
import type { FullContext } from '../_helpers/api-ctx.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RequestStores } from '../../src/db/index.js';
import { createMemory } from '../../src/entry/memory.js';
import { Layer } from '../../src/base/memory/entry.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { supersede } from '../../src/api/index.js';
import { readEntryIn, writeEntryIn } from '../../src/store/sqlite/fixtures.js';
import { storeFilesOf } from '../_helpers/env-global-opens.js';
import { apiCtx, onSession } from '../_helpers/api-ctx.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { initTestStore } from '../_helpers/store-template.js';
import { both, forAll, pick } from '../_helpers/property.js';

let tmpRoot: string;
let projectStore: string;
let globalStore: string;

const ctxFor = (hippoRoot: string): FullContext =>
  apiCtx(hippoRoot, 'default', { subject: 'supersede-provenance-test', role: 'admin' });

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
