// A chat start reads pulled memory files for a set time, and the next one reads the rest.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { loadPulledNotes } from '../../src/api/store-init.js';
import { serializeEntry } from '../../src/base/memory/markdown.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';

afterEach(() => {
  vi.restoreAllMocks();
});

it('reads one group when its time runs out, then the rest, and no file twice', async () => {
  const root = makeRoot('pulled-next-start');
  // A store with no memory reads every file at its first open.
  writeEntry(root, createMemory('The store already holds this'));
  mkdirSync(join(root, 'episodic'), { recursive: true });
  const entries = Array.from({ length: 45 }, (_, i) => createMemory(`Release step ${i} goes before the tag`));
  for (const entry of entries) writeFileSync(join(root, 'episodic', `${entry.id}.md`), serializeEntry(entry));
  const names = entries.map((entry) => `episodic/${entry.id}.md`);

  let now = 0;
  let groupTakes = 60_000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const ctx = apiCtx(root);
  const real = ctx.store.folderFiles;
  const asked: string[] = [];
  const folderFiles: typeof real = {
    ...real,
    importNew: (group, options) => {
      asked.push(...group);
      now += groupTakes;
      return real.importNew!(group, options);
    },
  };
  const chatStart = () => loadPulledNotes({ ...ctx, store: { ...ctx.store, folderFiles } }, () => names);

  const first = await chatStart();
  expect(first).toBeGreaterThan(0);
  expect(first).toBeLessThan(names.length);
  expect(asked).toHaveLength(first);

  groupTakes = 0;
  expect(await chatStart()).toBe(names.length - first);
  expect([...asked].sort()).toEqual([...names].sort());
  expect(loadAllEntries(root, 'default')).toHaveLength(names.length + 1);
});
