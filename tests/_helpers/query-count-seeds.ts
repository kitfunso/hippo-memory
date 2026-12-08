import { afterEach, vi } from 'vitest';
import { apiCtx, type FullContext } from './api-ctx.js';
import { makeRoot } from './make-root.js';
import { MEMORY_SELECT_COLUMNS } from '../../src/store/sqlite/runtime/rows.js';
import { createMemory } from '../../src/entry/memory.js';
import { type MemoryEntry } from '../../src/base/memory/entry.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { adminActor } from '../../src/api/types.js';
import { closeHippoDb } from '../../src/db/index.js';
import { writeEntriesTogether } from './root-forms.js';
import { openStore } from '../../src/store/sqlite/runtime/handles.js';
import { storeFilesOf } from './env-global-opens.js';
import { removeDir } from './remove-dir.js';

export const SIZES = [10, 200] as const;
export const ROW_READ = MEMORY_SELECT_COLUMNS;
const roots: string[] = [];

export function useQueryCountRoots(): void {
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of roots.splice(0)) removeDir(dir);
  });
}

export function freshRoot(label: string): string {
  const root = makeRoot(label);
  roots.push(root);
  return root;
}

export function ctxFor(root: string): FullContext {
  return apiCtx(root, 'default', adminActor('test:query-count'));
}

export function memory(content: string, extra: Partial<MemoryEntry> = {}): MemoryEntry {
  return { ...createMemory(content, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }), ...extra };
}

/** Seeds in one batch write, so a 200-row fixture stays well inside the test timeout on a loaded Windows runner. */
export function seed(
  ctx: FullContext,
  entries: readonly MemoryEntry[],
  after?: (db: ReturnType<typeof openStore>, e: MemoryEntry) => void,
): void {
  writeEntriesTogether(ctx.hippoRoot, entries);
  if (!after) return;
  const db = openStore(ctx.hippoRoot, storeFilesOf(ctx.hippoRoot).opens);
  try {
    for (const e of entries) after(db, e);
  } finally {
    closeHippoDb(db);
  }
}

export function rows(n: number, label: string, extra: Partial<MemoryEntry> = {}): MemoryEntry[] {
  return Array.from({ length: n }, (_, i) => memory(`${label} memory number ${i} about the zephyrine cache`, extra));
}
