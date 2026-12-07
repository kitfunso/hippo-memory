// The handle forms the root-keyed helpers open with: on the running test's session when its file holds one per test
// (sessionPerTest), else on a handle of their own, so a helper call costs what one call in a CLI command costs.
import type { DatabaseSyncLike, RequestStores } from '../../src/db/index.js';
import * as handles from '../../src/store/sqlite/runtime/handles.js';
import { type HandleOpener, type Handles, readWrite, type StoreFiles } from '../../src/store/sqlite/runtime/open.js';
import * as opens from './env-global-opens.js';

const held: (() => RequestStores)[] = [];

/** Puts `session` under the helpers until the returned release runs; sessionPerTest holds one around each test. */
export function holdSession(session: () => RequestStores): () => void {
  held.push(session);
  return () => void held.splice(held.lastIndexOf(session), 1);
}

const heldSession = (): RequestStores | undefined => held.at(-1)?.();

export function sqliteStore(
  hippoRoot: string,
  opts?: Parameters<typeof opens.sqliteStore>[1],
): ReturnType<typeof opens.sqliteStore> {
  return opens.sqliteStore(hippoRoot, { ...opts, session: opts?.session ?? heldSession() });
}

export function storeFilesOf(hippoRoot: string, opts?: Parameters<typeof opens.storeFilesOf>[1]): StoreFiles {
  return opens.storeFilesOf(hippoRoot, { ...opts, session: opts?.session ?? heldSession() });
}

export function handlesOf(hippoRoot: string, opts?: Parameters<typeof opens.handlesOf>[1]): Handles {
  return opens.handlesOf(hippoRoot, { ...opts, session: opts?.session ?? heldSession() });
}

/** `onHandle` of the adapter; the held session's handle stays open after the call. */
export function onHandle<T>(hippoRoot: string, fn: (db: DatabaseSyncLike) => T, open: HandleOpener = readWrite): T {
  const granted = { grant: opens.grantFor({ session: heldSession() }) };
  return handles.onHandle(hippoRoot, fn, (root) => open(root, granted));
}

/** `initStore` of the adapter, leaving the store's handle in the held session for the test's next call. */
export function initStore(hippoRoot: string): void {
  opens.initStore(hippoRoot, { session: heldSession() });
}
