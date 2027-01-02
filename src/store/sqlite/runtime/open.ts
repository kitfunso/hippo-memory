// The store's handle types and the legacy setup a first open runs; src/store/sqlite/runtime/handles.ts
// opens hippo.db, the source of truth, and Markdown and JSON files are human-readable mirrors of
// it.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_HALF_LIFE_DAYS, type StrengthModel } from '../../../base/memory/strength.js';
import type { Clock } from '../../../base/ports/infra.js';
import { type MemoryEntry, Layer } from '../../../base/memory/entry.js';
import {
  type DatabaseSyncLike,
  getMeta,
  setMeta,
  withWriteScope,
  pruneConsolidationRuns,
  type DbGrant,
} from '../../../db/index.js';
import type { OpenAt } from '../../../db/connect.js';
import { RejectedValueError } from '../../../base/errors/api-errors.js';
import { errorFields, errorMessage, log } from '../../../base/util/log.js';
import { type HippoIndex } from './rows.js';
import type { LegacyStats } from '../../../base/ports/store/reports.js';
import { audit } from '../audit/audit-event.js';
import { deserializeEntry } from '../../../base/memory/markdown.js';
import { stampOriginProjectForImport, upsertEntryRow } from '../entries/entry-row.js';
import { layerDir } from '../folder-files/mirrors.js';
import { isJsonObject, type JsonValue } from '../../../base/util/json.js';
import { CLI_ACTOR } from '../../../base/scope/actor.js';
import type { Host } from '../../../host/host.js';
import { MACHINE_FILES } from '../../../host/key-gitignore.js';
import { META_KEY } from '../../../db/meta.js';
import { handleNow, handleStamp } from './handle-clock.js';

/** The strength model a store scores by and the clock its writes stamp by, both fixed when it
 * opens. */
export interface StoreModel {
  readonly strength: StrengthModel;
  readonly clock: Clock;
}

/** The folder a store keeps its mirror files in, beside hippo.db, with the model its root opened
 * it with; an adapter hands it on and never reads it. `host` keeps the folder's project walk and
 * shared flag for the store's life. */
export interface StoreFiles extends StoreModel, OpenAt {
  readonly host: Host;
  /** What each open of the store passes: its grant and its lock wait. */
  readonly opens: GrantedOpens;
}

/** A store's grant, with the lock wait of each open that names none. */
export interface GrantedOpens {
  readonly grant: DbGrant;
  readonly busyWaitMs?: number | undefined;
}

export type HandleOpener = (hippoRoot: string, opts: GrantedOpens) => DatabaseSyncLike;

/** A read-write handle on the store's grant. */
export const readWrite: HandleOpener = (hippoRoot, { grant, busyWaitMs }) =>
  grant.open(hippoRoot, busyWaitMs);

/** A read-only handle on the store's grant, which leaves the store as it is. */
export const readOnly: HandleOpener = (hippoRoot, { grant }) => grant.openReadOnly(hippoRoot);

/** One call on a handle of the store's own, closed after; `open` defaults to a bare handle,
 * `openStore` also sets up the mirror folders. */
export type OnHandle = <T>(
  fn: (db: DatabaseSyncLike, files: StoreFiles) => T,
  open?: HandleOpener,
) => T;

export type OnHandleAsync = <T>(
  fn: (db: DatabaseSyncLike, files: StoreFiles) => Promise<T>,
  open?: HandleOpener,
) => Promise<T>;

/** An opener that waits on a locked store for `busyWaitMs` in place of the store's own wait. */
export function waitingOpener(
  busyWaitMs: number | undefined,
  open: HandleOpener = readWrite,
): HandleOpener {
  return (hippoRoot, opts) => open(hippoRoot, { ...opts, busyWaitMs });
}

/** What an adapter gets of the store it serves: the openers and the files beside hippo.db, never
 * the folder itself. */
export interface Handles {
  readonly on: OnHandle;
  readonly onAsync: OnHandleAsync;
  /** A bare handle the caller closes, for work that keeps one across several calls. */
  readonly open: () => DatabaseSyncLike;
  readonly files: StoreFiles;
}

/** Whether the store holds any memory row; existence, not COUNT(*), which would walk every row
 * on each open. */
export function holdsMemory(db: DatabaseSyncLike): boolean {
  return db.prepare(`SELECT 1 AS x FROM memories LIMIT 1`).get() !== undefined;
}

/** A store with no memories starts on the current default half-life base so `hippo sleep` never
 * migrates it; one that holds memories but no recorded base predates the record and keeps the
 * legacy 7-day base until sleep migrates it. */
export function recordHalfLifeBaseForNewStore(db: DatabaseSyncLike): void {
  if (getMeta(db, META_KEY.halfLifeBase, '') !== '') return;
  if (holdsMemory(db)) return;
  setMeta(db, META_KEY.halfLifeBase, String(DEFAULT_HALF_LIFE_DAYS));
  setMeta(db, META_KEY.typedHalfLife, '1');
}

/** Every id this store removed or let fade, so an old file of one is not imported again. A reject, a
 * resolve and a removed project or person name the rows they took in `removedIds`. */
function idsRemovedHere(db: DatabaseSyncLike): Set<string> {
  // SAFETY: memory_id and dormant_memories.id are NOT NULL, the target_id read is filtered, and each
  // removedIds value is a memory id.
  const rows = db
    .prepare(
      `SELECT target_id AS id FROM audit_log
       WHERE op = 'forget' AND target_id IS NOT NULL
       UNION SELECT memory_id FROM raw_archive
       UNION SELECT id FROM dormant_memories
       UNION SELECT j.value FROM audit_log AS a, json_each(a.metadata_json, '$.removedIds') AS j
       WHERE a.op IN ('conflict_resolve', 'reject_value', 'project_remove', 'forget_person')`,
    )
    .all() as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

/** Imports a markdown-era store's mirrors into an empty hippo.db once; true when it imported any
 * row. */
export function bootstrapLegacyStore(db: DatabaseSyncLike, hippoRoot: string, host: Host): boolean {
  if (holdsMemory(db)) return false;
  // The row check misses an all-rejected bootstrap (memories stays empty), which would re-run the
  // import on every open and duplicate consolidation_runs; this meta flag settles it.
  if (getMeta(db, META_KEY.legacyBootstrapCompleted, '0') === '1') return false;

  const legacyEntries = readLegacyMarkdownEntries(hippoRoot, handleNow(db));
  if (legacyEntries.length === 0) return false;
  // A store whose last note was forgotten is empty too, and a file can outlive its note.
  const removed = idsRemovedHere(db);
  const entries = legacyEntries.filter((entry) => !removed.has(entry.id));

  withWriteScope(db, 'bootstrap_legacy_store', () => {
    if (entries.length > 0) {
      importLegacyEntries(db, hippoRoot, host, entries, 'bootstrapLegacyStore');
      importLegacyIndexAndStats(db, hippoRoot);
    }

    // Stamp completion even when every row was rejected or removed; see the gate above.
    setMeta(db, META_KEY.legacyBootstrapCompleted, '1');
  });
  return entries.length > 0;
}

// Hippo rewrites these in a layer folder and they never get a row, so each would stay unread.
const OWN_FILE_STARTS = MACHINE_FILES.filter((name) => name.endsWith('*.md')).map((name) =>
  name.slice(0, -'*.md'.length),
);

/** The memory files in the layer folders whose id has no row here and was not removed; opens none. */
export function unreadFiles(db: DatabaseSyncLike, { hippoRoot }: StoreFiles): string[] {
  const names = Object.values(Layer).flatMap((layer) => {
    const dir = layerDir(hippoRoot, layer);
    return fs.existsSync(dir) ? fs.readdirSync(dir).map((file) => `${layer}/${file}`) : [];
  });
  const held = idsWithRows(db);
  const rowless = names.filter(
    (name) =>
      name.endsWith('.md') &&
      !held.has(path.basename(name, '.md')) &&
      !OWN_FILE_STARTS.some((start) => name.startsWith(start)),
  );
  // The removed ids take a scan of the audit log, so a start with nothing new never asks.
  if (rowless.length === 0) return [];
  const removed = idsRemovedHere(db);
  return rowless.filter((name) => !removed.has(path.basename(name, '.md')));
}

/** Reads in those of `names` that have no row here, but for those this store removed and those that
 * `keep` drops; how many landed. A file whose row exists is left alone, so an edit never lands. Any
 * other file stays out: an older release left the files of memories it removed. */
export function importNewFiles(
  db: DatabaseSyncLike,
  { hippoRoot, host }: StoreFiles,
  names: readonly string[],
  keep: (entries: MemoryEntry[]) => MemoryEntry[] = (entries) => entries,
): number {
  const held = idsKnownHere(db);
  const shared = new Set(names);
  const isNew = (id: string, name: string): boolean => shared.has(name) && !held.has(id);
  const found = readLegacyMarkdownEntries(hippoRoot, handleNow(db), isNew);
  if (found.length === 0) return 0;
  return withWriteScope(db, 'import_new_files', () => {
    // Another command can have written one since, and a copied file carries the first one's id.
    const known = idsKnownHere(db);
    const entries = found.filter(({ id }) => !known.has(id) && known.add(id));
    return importLegacyEntries(db, hippoRoot, host, keep(entries), 'importNewFiles');
  });
}

function idsWithRows(db: DatabaseSyncLike): Set<string> {
  // SAFETY: memories.id is the primary key.
  const rows = db.prepare(`SELECT id FROM memories`).all() as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

/** Every id this store holds, removed or let fade. */
function idsKnownHere(db: DatabaseSyncLike): Set<string> {
  return new Set([...idsWithRows(db), ...idsRemovedHere(db)]);
}

/** Returns how many landed: a rejected value is skipped. */
function importLegacyEntries(
  db: DatabaseSyncLike,
  hippoRoot: string,
  host: Host,
  legacyEntries: MemoryEntry[],
  caller: string,
): number {
  // Guard live per row: a stale markdown mirror could resurrect a rejected value. Plain audit()
  // inline, because nothing rolls back on a per-row skip.
  let rejectedCount = 0;
  for (const entry of legacyEntries) {
    // v39: legacy markdown carries no origin_project; stamp from the store location so bootstrapped
    // rows stay visible to ambient context.
    const stamped = stampOriginProjectForImport(host, hippoRoot, entry);
    try {
      upsertEntryRow(db, stamped);
    } catch (err) {
      if (err instanceof RejectedValueError) {
        rejectedCount++;
        audit(db, 'reject_refusal', {
          targetId: err.entryId,
          metadata: { digest: err.digest, reason: err.reason },
          actor: CLI_ACTOR,
          tenantId: err.tenantId,
        });
        continue;
      }
      throw err;
    }
  }
  if (rejectedCount > 0) {
    log.warn(`${caller}: skipped ${rejectedCount} rejected value(s) found in legacy mirrors`);
  }
  return legacyEntries.length - rejectedCount;
}

function importLegacyIndexAndStats(db: DatabaseSyncLike, hippoRoot: string): void {
  const legacyIndex = readLegacyIndexFile(hippoRoot);
  setMeta(db, META_KEY.lastRetrievalIds, JSON.stringify(legacyIndex.last_retrieval_ids ?? []));
  // Legacy index.json predates last_trace_id, so '' is normal; accept only a clean digit string
  // rather than trusting a hand-edited or corrupt index.json.
  const legacyTraceId = String(legacyIndex.last_trace_id ?? '');
  setMeta(db, META_KEY.lastTraceId, /^\d+$/.test(legacyTraceId) ? legacyTraceId : '');

  const legacyStats = readLegacyStatsFile(hippoRoot);
  setMeta(db, META_KEY.totalRemembered, String(Number(legacyStats.total_remembered ?? 0)));
  setMeta(db, META_KEY.totalRecalled, String(Number(legacyStats.total_recalled ?? 0)));
  setMeta(db, META_KEY.totalForgotten, String(Number(legacyStats.total_forgotten ?? 0)));

  const runs = Array.isArray(legacyStats.consolidation_runs) ? legacyStats.consolidation_runs : [];
  const insertRun = db.prepare(
    `INSERT INTO consolidation_runs(timestamp, decayed, merged, removed) VALUES (?, ?, ?, ?)`,
  );
  for (const run of runs) {
    if (!isJsonObject(run)) continue;
    const row = run;
    insertRun.run(
      String(row.timestamp ?? handleStamp(db)),
      Number(row.decayed ?? 0),
      Number(row.merged ?? 0),
      Number(row.removed ?? 0),
    );
  }
  // Same cap as every later sleep, so stats.json and the table agree from the first open.
  pruneConsolidationRuns(db);
}

/** The entries of the memory files that `wanted` takes. A pull can bring any text, and the id and
 * layer make the path that hippo later writes and deletes, so a file counts only under the name and
 * in the folder hippo gives its memory. */
function readLegacyMarkdownEntries(
  hippoRoot: string,
  now: Date,
  wanted: (id: string, name: string) => boolean = () => true,
): MemoryEntry[] {
  const entries: MemoryEntry[] = [];
  for (const layer of Object.values(Layer)) {
    const dir = layerDir(hippoRoot, layer);
    if (!fs.existsSync(dir)) continue;

    for (const file of fs.readdirSync(dir)) {
      const id = path.basename(file, '.md');
      if (!file.endsWith('.md') || !wanted(id, `${layer}/${file}`)) continue;
      try {
        const entry = deserializeEntry(fs.readFileSync(path.join(dir, file), 'utf8'), now);
        if (entry?.id === id && entry.layer === layer) entries.push(entry);
        else if (entry) log.warn(`store: skipped ${layer}/${file}: wrong name or folder`);
      } catch (err) {
        log.warn(
          `store: skipped unreadable legacy file ${file}: ${errorMessage(err)}`,
          errorFields(err),
        );
      }
    }
  }
  return entries;
}

function readLegacyJsonObject(file: string): { [key: string]: JsonValue } | null {
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    log.warn(
      `store: unreadable ${path.basename(file)} read as empty: ${errorMessage(err)}`,
      errorFields(err),
    );
    return null;
  }
  if (!isJsonObject(parsed)) {
    log.warn(`store: ${path.basename(file)} is not a JSON object, read as empty`);
    return null;
  }
  return parsed;
}

function readLegacyIndexFile(hippoRoot: string): HippoIndex {
  const indexPath = path.join(hippoRoot, 'index.json');
  const empty: HippoIndex = {
    version: 1,
    entries: {},
    last_retrieval_ids: [],
    last_trace_id: null,
  };
  if (!fs.existsSync(indexPath)) return empty;
  // SAFETY: index.json is written by writeIndexMirror as a HippoIndex; readers default every field,
  // so only the object shape is checked.
  return (readLegacyJsonObject(indexPath) as HippoIndex | null) ?? empty;
}

function readLegacyStatsFile(hippoRoot: string): LegacyStats {
  const statsPath = path.join(hippoRoot, 'stats.json');
  const empty: LegacyStats = {
    total_remembered: 0,
    total_recalled: 0,
    total_forgotten: 0,
    consolidation_runs: [],
  };
  if (!fs.existsSync(statsPath)) return empty;
  // SAFETY: callers guard every field read with `?? 0` / `Array.isArray`, so only the object shape
  // is checked.
  return (readLegacyJsonObject(statsPath) as LegacyStats | null) ?? empty;
}
