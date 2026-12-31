// The suite's check of the memory files a pull brings, for a store that keeps them in a folder.
import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { createMemory, type MemoryEntry } from '../../base/memory/entry.js';
import { serializeEntry } from '../../base/memory/markdown.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../base/memory/strength.js';
import type { HippoStore } from '../../base/ports/store-index.js';
import type { ConformanceRunner } from '../store-conformance.js';

const TENANT = 'conf-pulled';
const DELETED = 'never restart the payment queue during office hours';
const REFUSED = 'deploy the billing service on friday evening';

const memory = (text: string): MemoryEntry =>
  createMemory(text, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, tenantId: TENANT }, new Date());

/** Writes the file a pull would bring; returns its name under the store folder. */
function bring(folder: string, entry: MemoryEntry): string {
  mkdirSync(path.join(folder, entry.layer), { recursive: true });
  writeFileSync(path.join(folder, entry.layer, `${entry.id}.md`), serializeEntry(entry));
  return `${entry.layer}/${entry.id}.md`;
}

/** The calls of a store that reads in pulled files, with one row so it counts as in use;
 * undefined on a store that does not. */
async function pulledInto(store: HippoStore) {
  const files = store.folderFiles;
  const remove = store.entryWrites.remove?.bind(store.entryWrites);
  if (!files?.unread || !files.importNew || !remove) return undefined;
  const actor = 'conformance';
  const add = async (entry: MemoryEntry) => {
    await store.entryWrites.writeEntry({ entry, actor });
    return entry;
  };
  const forget = (id: string) =>
    remove({ tenantId: TENANT, actor, ownScope: null, id, role: 'admin', named: true });
  await add(memory('the release notes live beside the changelog'));
  const { folder } = await files.home();
  return {
    folder,
    add,
    forget,
    unread: files.unread.bind(files),
    importNew: files.importNew.bind(files),
  };
}

/** `withStore` opens a fresh, empty store and closes it after the check. */
export function pulledFileChecks(
  { describe, it, expect }: ConformanceRunner,
  withStore: (run: (store: HippoStore) => Promise<void>) => Promise<void>,
): void {
  describe('store conformance: pulled memory files', () => {
    it('names as unread a file with no row, and not one it holds or removed', () =>
      withStore(async (store) => {
        const pulled = await pulledInto(store);
        if (!pulled) return;
        const removed = await pulled.add(memory('the old export job runs at noon'));
        await pulled.forget(removed.id);
        bring(pulled.folder, removed);
        const name = bring(pulled.folder, memory('the new export job runs at night'));
        mkdirSync(path.join(pulled.folder, 'buffer'), { recursive: true });
        writeFileSync(path.join(pulled.folder, 'buffer', 'active-task.md'), 'the task in hand');
        expect((await pulled.unread()).join()).toBe(name);
        expect(await pulled.importNew([name])).toBe(1);
        expect((await pulled.unread()).join()).toBe('');
      }));

    it('keeps out deleted and rejected words said elsewhere, and reads deleted ones on request', () =>
      withStore(async (store) => {
        const pulled = await pulledInto(store);
        if (!pulled) return;
        const gone = await pulled.add(memory(DELETED));
        await pulled.forget(gone.id);
        const by = { tenantId: TENANT, actor: 'conformance', ownScope: null };
        await store.rejections?.apply({ ...by, reason: 'wrong', value: REFUSED });
        const names = [DELETED, REFUSED].map((text) => bring(pulled.folder, memory(text)));
        expect(await pulled.importNew(names, { said: 'elsewhere' })).toBe(0);
        expect(await pulled.importNew(names.slice(0, 1))).toBe(1);
      }));
  });
}
