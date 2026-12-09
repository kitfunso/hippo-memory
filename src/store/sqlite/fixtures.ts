// The ./testing entry's hippo.db seams, its one door into the adapter: evals seed and read a store
// folder, and benchmarks a handle they open themselves. The kit is synchronous and the port is not,
// so each seam runs on a handle.
import type { AmbientTallies } from '../../base/memory/ambient.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { ALL_TENANTS } from '../../base/util/tenant.js';
import type { DormantMove } from '../../base/ports/store/consolidation.js';
import type { AmbientStoreFilter } from '../../base/ports/store/context-reads.js';
import type { RecallSearchEntriesOptions } from '../../base/ports/store/sharing.js';
import * as ambient from './recall/ambient.js';
import * as batches from './entries/delete-and-batch.js';
import * as entryReads from './entries/entry-reads.js';
import * as entryWrites from './entries/entry-writes.js';
import type { WriteEntryOptions } from './entries/entry-writes.js';
import {
  initStore as initStoreWith,
  onHandle,
  openStore,
  storeFilesOf,
} from './runtime/handles.js';
import { hippoHomeDir } from '../../host/agent-homes.js';
import { readWrite, type StoreFiles } from './runtime/open.js';
import type { SqliteStoreOptions } from './runtime/grant.js';
import type { DatabaseSyncLike } from '../../db/index.js';
import { listRecallEntries } from './recall/search-rows.js';
import * as vectorIndex from './vectors/vector-index.js';

export { upsertEntryRow } from './entries/entry-row.js';
export { writeEntryDbOnly, type WriteEntryOptions } from './entries/entry-writes.js';
export { buildIndexFromDb, writeIndexMirror } from './folder-files/mirrors.js';
export { listVectorCandidateEntries } from './recall/search-rows.js';
export { writeDeliveryEventOnHandle } from './ledger/delivery-ledger.js';
export { recordTokenUse, tokensBySession } from './ledger/token-ledger.js';

const kitFiles = (hippoRoot: string): StoreFiles =>
  storeFilesOf(hippoRoot, { globalRoot: hippoHomeDir() });

export function initStore(
  hippoRoot: string,
  opts: Omit<SqliteStoreOptions, 'globalRoot'> & { readonly globalRoot?: string | undefined } = {},
): void {
  initStoreWith(hippoRoot, { ...opts, globalRoot: opts.globalRoot ?? hippoHomeDir() });
}

/** Write an entry to SQLite and refresh mirrors. `opts.actor` defaults to 'cli'. */
export function writeEntry(hippoRoot: string, entry: MemoryEntry, opts?: WriteEntryOptions): void {
  writeEntryIn(kitFiles(hippoRoot), entry, opts);
}

/** Every tenant's entries, oldest first: an eval reads the whole folder it seeded. */
export function loadAllEntries(hippoRoot: string): MemoryEntry[] {
  return loadAllEntriesIn(kitFiles(hippoRoot));
}

// The forms on `files`: an eval that builds them with a session runs its calls on one handle per
// store.
const openOn =
  (files: StoreFiles) =>
  (hippoRoot: string): DatabaseSyncLike =>
    openStore(hippoRoot, files.opens);

export function writeEntryIn(
  files: StoreFiles,
  entry: MemoryEntry,
  opts?: WriteEntryOptions,
): void {
  onHandle(
    files.hippoRoot,
    (db) => entryWrites.writeEntryOn(db, files, entry, opts),
    openOn(files),
  );
}

export function loadAllEntriesIn(files: StoreFiles): MemoryEntry[] {
  return onHandle(
    files.hippoRoot,
    (db) => [...entryReads.iterateEveryTenantEntries(db)],
    openOn(files),
  );
}

export function readEntryIn(files: StoreFiles, id: string): MemoryEntry | null {
  return onHandle(
    files.hippoRoot,
    (db) => entryReads.readEntry(db, id, ALL_TENANTS),
    openOn(files),
  );
}

/** Every stored vector keyed by memory id; `{}` when none. */
export function loadEmbeddingIndex(hippoRoot: string): Record<string, number[]> {
  const files = kitFiles(hippoRoot);
  return onHandle(
    hippoRoot,
    (db) => vectorIndex.listAllVectors(db),
    (root) => readWrite(root, files.opens),
  );
}

/** The eval kit's positional `loadRecallSearchEntries` serves the frozen q3b-ranker-floor
 * benchmark through this. */
export function listRecallEntriesInFolder(
  hippoRoot: string,
  query: string,
  options: RecallSearchEntriesOptions,
): MemoryEntry[] {
  return onHandle(
    hippoRoot,
    (db) => listRecallEntries(db, query, options),
    openOn(kitFiles(hippoRoot)),
  );
}

/** The per-prompt tally, timed by scripts/checks/check-request-path-timing.mjs on a folder it seeds. */
export function countAmbientInFolder(
  hippoRoot: string,
  tenantId: string,
  filter: AmbientStoreFilter,
): AmbientTallies {
  const files = kitFiles(hippoRoot);
  return onHandle(
    hippoRoot,
    (db) => ambient.countAmbient(db, files, tenantId, filter),
    openOn(files),
  );
}

/** `batchWriteAndDelete` on a handle of its own; an empty batch opens no store. */
export function batchWriteAndDeleteInFolder(
  hippoRoot: string,
  toWrite: MemoryEntry[],
  toDeleteIds: string[],
  opts?: { snapshot?: ReadonlyMap<string, MemoryEntry>; dormant?: DormantMove[] },
): string[] {
  if (toWrite.length === 0 && toDeleteIds.length === 0 && (opts?.dormant ?? []).length === 0) {
    return [];
  }
  const files = kitFiles(hippoRoot);
  return onHandle(
    hippoRoot,
    (db) => batches.batchWriteAndDelete(db, { files, toWrite, toDeleteIds, opts }),
    openOn(files),
  );
}
