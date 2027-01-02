// The suite's check of what a deleted note keeps out of a chat save, for a store that keeps marks.
import { createMemory, type MemoryEntry } from '../../base/memory/entry.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../base/memory/strength.js';
import type { HippoStore } from '../../base/ports/store-index.js';
import type { ConformanceRunner } from '../store-conformance.js';
import { pulledFileChecks } from './pulled-files.js';

const TENANT = 'conf-forgotten';
const TEXT = 'never deploy the billing service on friday';
const BY = { tenantId: TENANT, actor: 'conformance', ownScope: null } as const;

/** The two calls that a store with marks has; undefined on a store that keeps none. */
function marksOf({ entryWrites, rejections }: HippoStore) {
  if (!entryWrites.remove || !rejections?.forgottenAmong) return undefined;
  return { remove: entryWrites.remove.bind(entryWrites), rejections };
}

async function addAndForget(store: HippoStore, text = TEXT): Promise<void> {
  const options = { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, tenantId: TENANT };
  const entry: MemoryEntry = createMemory(text, options, new Date());
  await store.entryWrites.writeEntry({ entry, actor: BY.actor });
  await marksOf(store)?.remove({ ...BY, id: entry.id, role: 'admin', named: true });
}

/** A time of the store's own clock that no other step here shares. */
async function moment(): Promise<string> {
  const wait = () => new Promise((resolve) => setTimeout(resolve, 5));
  await wait();
  const at = new Date().toISOString();
  await wait();
  return at;
}

/** Whether a chat save leaves the text out. */
const leftOut = async ({ rejections }: HippoStore, saidAt?: string, tenantId = TENANT) => {
  const row = { content: `Remember this: ${TEXT}.` };
  return (await rejections?.forgottenAmong?.(tenantId, [{ row, projectNames: [], saidAt }]))?.[0];
};

async function checkFinishedItems(
  store: HippoStore,
  expect: ConformanceRunner['expect'],
): Promise<void> {
  const hooks = store.compactionHooks;
  if (!marksOf(store) || !hooks) return;
  await addAndForget(store);
  const keep = 'Rule: Always run the integration tests before a release';
  const payload = { sessionId: 'billing', trigger: null, cwd: null, transcriptPath: null };
  const text = { summary: TEXT, items: [keep, `Rule: ${TEXT}`] };
  const spool = { tenantId: TENANT, payload, text, at: new Date(), importKey: 'billing' };
  const record = await hooks.recordSpooled(spool, {});
  const saved = await hooks.saveRecordItems(TENANT, record, {
    baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
  });
  expect(saved.failure).toBe(null);
  const done = await hooks.recordSpooled(spool, {});
  expect(done.id).toBe(record.id);
  expect(done.items.join('\n')).toBe(keep);
}

/** `withStore` opens a fresh, empty store and closes it after the check. */
export function forgottenChecks(
  runner: ConformanceRunner,
  withStore: (run: (store: HippoStore) => Promise<void>) => Promise<void>,
): void {
  // A pulled file is one more way for the words of a deleted note to come back.
  pulledFileChecks(runner, withStore);
  const { describe, it, expect } = runner;
  describe('store conformance: words of a deleted note', () => {
    it('keeps out a chat save with the home folder masked', () =>
      withStore(async (store) => {
        if (!marksOf(store)) return;
        await addAndForget(store, 'Always store the billing cache under /home/alice/build/cache');
        const row = { content: 'Always store the billing cache under [home]/build/cache' };
        const held = await store.rejections?.forgottenAmong?.(TENANT, [{ row, projectNames: [] }]);
        expect(held?.[0]).toBe(true);
      }));

    it('keeps out what was said before the last delete, and nothing said after it', () =>
      withStore(async (store) => {
        if (!marksOf(store)) return;
        const before = await moment();
        expect(await leftOut(store, before)).toBe(false);
        await addAndForget(store);
        const between = await moment();
        expect(await leftOut(store, before)).toBe(true);
        expect(await leftOut(store)).toBe(true);
        expect(await leftOut(store, between)).toBe(false);
        expect(await leftOut(store, before, 'conf-other')).toBe(false);
        await addAndForget(store);
        expect(await leftOut(store, between)).toBe(true);
        expect(await leftOut(store, await moment())).toBe(false);
      }));

    it('leaves a refused item out of the finished record when it is read again', () =>
      withStore((store) => checkFinishedItems(store, expect)));

    it('counts the later time of a delete and a reject, until the reject is lifted', () =>
      withStore(async (store) => {
        const rejections = marksOf(store)?.rejections;
        if (!rejections) return;
        await addAndForget(store);
        const between = await moment();
        const { digest } = await rejections.apply({ ...BY, reason: 'wrong', value: TEXT });
        expect(await leftOut(store, between)).toBe(true);
        await rejections.lift(TENANT, digest, BY.actor);
        expect(await leftOut(store, between)).toBe(false);
        expect(await leftOut(store)).toBe(true);
      }));
  });
}
