import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createMemory } from '../../src/entry/memory.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import type { CreateMemoryOptions, MemoryEntry } from '../../src/base/memory/entry.js';
import { listRecallEntriesInFolder } from '../../src/store/sqlite/fixtures.js';
import { recallScopeFilter } from '../../src/base/scope/recall-scope.js';
import { makeRoot } from '../_helpers/make-root.js';
import { batchWriteAndDeleteInFolder, loadVectorCandidateEntries, saveEmbeddingIndex } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';

const S = 'slack:private:C1';
const T = 'slack:private:C2';
const OWN = 'personal:private:alice';
const LEGACY = 'unknown:legacy';
const TENANT = 'default';
const QUERY = [1, 0, 0];

interface Seeded {
  readonly scope: string | null;
  readonly tenantId?: string;
  readonly originProject: string;
}

const ROWS: Readonly<Record<string, Seeded>> = {
  team: { scope: null, originProject: '' },
  s: { scope: S, originProject: '' },
  t: { scope: T, originProject: '' },
  own: { scope: OWN, originProject: '' },
  legacy: { scope: LEGACY, originProject: '' },
  sother: { scope: S, originProject: 'other' },
  sproj: { scope: S, originProject: 'proj' },
  sb: { scope: S, tenantId: 'b', originProject: '' },
};

let dir: string;
let root: string;

function mem(content: string, opts: Partial<CreateMemoryOptions>): MemoryEntry {
  return createMemory(content, { tenantId: TENANT, baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, ...opts });
}

function seed(): void {
  const rows = Object.entries(ROWS).map(([key, { originProject, ...options }]) => ({
    ...mem(`zebrafish note ${key} keeps the build cache warm`, { ...options, tags: [`who:${key}`] }),
    originProject,
  }));
  batchWriteAndDeleteInFolder(root, rows, []);
  saveEmbeddingIndex(root, Object.fromEntries(rows.map((e) => [e.id, QUERY])));
}

const keysOf = (entries: readonly MemoryEntry[]): string[] =>
  entries.flatMap((e) => e.tags.filter((t) => t.startsWith('who:')).map((t) => t.slice(4))).sort();

interface Load {
  readonly tenantId?: string;
  readonly explicitScopeMode?: 'exact' | 'additive';
  readonly originProjects?: readonly string[];
  readonly ownScope?: string;
  readonly grants?: readonly string[];
}

function load(options: Load): MemoryEntry[] {
  return listRecallEntriesInFolder(root, 'zebrafish', {
    limit: 50,
    tenantId: TENANT,
    explicitScopeMode: 'exact',
    includeSuperseded: false,
    ...options,
  });
}

beforeEach(() => {
  dir = makeRoot('grant-sites', { init: false });
  for (const name of ['HOME', 'USERPROFILE', 'HIPPO_HOME']) vi.stubEnv(name, dir);
  root = path.join(dir, 'server', '.hippo');
  fs.mkdirSync(root, { recursive: true });
  initTestStore(root);
  seed();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('lexical recall with grants', () => {
  it('a granted scope is read in the caller tenant, and no other restricted scope', () => {
    expect(keysOf(load({ grants: [S] }))).toEqual(['s', 'sother', 'sproj', 'team']);
  });

  it("a granted scope stays inside the caller's projects", () => {
    expect(keysOf(load({ grants: [S], originProjects: ['proj'] }))).toEqual(['s', 'sproj', 'team']);
  });

  it('a granted scope is read in tenant b from the rows of tenant b only', () => {
    expect(keysOf(load({ tenantId: 'b', grants: [S] }))).toEqual(['sb']);
  });

  it('a personal scope is never granted, and a legacy scope is read only when granted', () => {
    expect(keysOf(load({ grants: [OWN] }))).toEqual(['team']);
    expect(keysOf(load({ grants: [LEGACY] }))).toEqual(['legacy', 'team']);
  });

  it('an empty list reads the same ids in the same order as no list', () => {
    const ids = (entries: readonly MemoryEntry[]): string[] => entries.map((e) => e.id);
    expect(ids(load({ grants: [] }))).toEqual(ids(load({})));
  });

  it('the additive mode with no scope named takes no grants', () => {
    expect(keysOf(load({ explicitScopeMode: 'additive', grants: [S] }))).toEqual(['team']);
  });
});

describe('vector recall with grants', () => {
  it('the vector arm admits the granted scope in the caller tenant', async () => {
    const found = await loadVectorCandidateEntries(root, QUERY, {
      tenantId: TENANT,
      scope: recallScopeFilter(undefined, 'exact', undefined, [S]),
      includeSuperseded: false,
    });
    expect(keysOf(found)).toEqual(['s', 'sother', 'sproj', 'team']);
  });
});
