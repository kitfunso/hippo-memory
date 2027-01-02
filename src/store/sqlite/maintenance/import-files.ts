// The port calls the published importers make on hippo.db, kept synchronous because those importers
// return their result rather than a Promise.
import type { MemoryEntry } from '../../../base/memory/entry.js';
import { INVALIDATED_TAG, isReplacedByDecision } from '../../../base/memory/stale-mark.js';
import { isImportSwap } from '../../../base/records/merge-undo.js';
import { duplicateKey, identityText } from '../../../base/util/same-text.js';
import type { TenantId } from '../../../base/util/tenant.js';
import type { CopySwap, EntryWrite } from '../../../base/ports/store/entry-writes.js';
import type { EntryFilter } from '../../../base/ports/store/reports.js';
import type { RejectionCheck } from '../../../base/ports/store/rejections.js';
import type { EntryTextKey } from '../../../base/ports/store/sharing.js';
import { type DatabaseSyncLike, withWriteScope } from '../../../db/index.js';
import { listTextKeysHolding } from '../sharing/copy-rows.js';
import { readEntriesByIds } from '../entries/entry-reads.js';
import { supersedeInTx, writeEntryMirrors, writeEntryRow } from '../entries/entry-writes.js';
import { passFactsToTwins } from '../entries/merge-sources.js';
import type { SqliteStoreOptions } from '../runtime/grant.js';
import { handlesOf, openStore } from '../runtime/handles.js';
import { inPortTerms } from '../runtime/port-errors.js';
import { refusedAmong } from '../review/rejections.js';

/** The FolderFiles, EntryWrites, Rejections and Sharing calls an import makes, each answered at
 * once. */
interface SqliteImportFiles {
  ensure(): void;
  writeEntry(write: EntryWrite): void;
  refusedAmong(checks: readonly RejectionCheck[]): boolean[];
  textKeysHolding(filter: EntryFilter, texts: readonly string[]): EntryTextKey[];
  swapCopies(swap: CopySwap): void;
  setAsideAmong(tenantId: TenantId, texts: readonly string[]): boolean[];
}

/** An import's own swap is no person's decision, so a row it took does not count as set aside. */
function setAsideAmong(
  db: DatabaseSyncLike,
  tenantId: TenantId,
  texts: readonly string[],
): boolean[] {
  const held = listTextKeysHolding(db, { tenantId }, texts).map(({ id }) => id);
  const rows = [...readEntriesByIds(db, held, tenantId).values()].filter(
    (row) => row.source !== 'consolidation',
  );
  const nextIds = rows.flatMap((row) => row.supersededBy ?? []);
  const nexts = readEntriesByIds(db, nextIds, tenantId);
  const isSetAside = (row: MemoryEntry): boolean => {
    if (row.tags.includes(INVALIDATED_TAG) || isReplacedByDecision(row)) return true;
    if (row.supersededBy === null) return false;
    const next = nexts.get(row.supersededBy);
    return next === undefined || !isImportSwap(row, next);
  };
  return texts.map((text) => {
    const key = duplicateKey(text);
    const holders = rows.filter((row) => duplicateKey(identityText(row)) === key);
    return holders.length > 0 && holders.every(isSetAside);
  });
}

/** The rows are picked again inside the write scope, so a row pinned or superseded meanwhile
 * stays. */
function swapCopies(db: DatabaseSyncLike, hippoRoot: string, swap: CopySwap): void {
  const { tenantId, actor, texts, pick } = swap;
  const read = () => {
    const held = listTextKeysHolding(db, { tenantId, live: true }, texts);
    const byId = readEntriesByIds(
      db,
      held.map((row) => row.id),
      tenantId,
    );
    return { byId, swaps: pick([...byId.values()]) };
  };
  if (read().swaps.length === 0) return;
  const superseded = withWriteScope(db, 'swap_copies', () => {
    const { byId, swaps } = read();
    return swaps.flatMap(({ id, newId }) => {
      const row = byId.get(id);
      // The new note holds the old one's words, so the facts read out of them stay true.
      if (row === undefined) return [];
      passFactsToTwins(db, [{ id, twinId: newId }]);
      const won = supersedeInTx(db, { tenantId, id, newId, says: row.content, actor });
      return won ? [{ ...row, supersededBy: newId }] : [];
    });
  });
  for (const row of superseded) writeEntryMirrors(hippoRoot, row);
}

/** hippo.db under `hippoRoot` as an import reaches it, each call on its own short-lived handle
 * and each throw in the port's terms, as a store's rejection would be. */
export function sqliteImportFiles(hippoRoot: string, opts: SqliteStoreOptions): SqliteImportFiles {
  const { on, files } = handlesOf(hippoRoot, opts);
  return {
    ensure: () => inPortTerms(() => on(() => undefined, openStore)),
    writeEntry: (write) =>
      inPortTerms(() => on((db) => writeEntryRow(db, files, write), openStore)),
    refusedAmong: (checks) => inPortTerms(() => on((db) => refusedAmong(db, checks))),
    textKeysHolding: (filter, texts) =>
      inPortTerms(() => on((db) => listTextKeysHolding(db, filter, texts), openStore)),
    swapCopies: (swap) => inPortTerms(() => on((db) => swapCopies(db, hippoRoot, swap), openStore)),
    setAsideAmong: (tenantId, texts) =>
      inPortTerms(() => on((db) => setAsideAmong(db, tenantId, texts), openStore)),
  };
}
