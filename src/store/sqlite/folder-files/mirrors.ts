// The mirrors derived from the database: the memory markdown files, the open-conflict files,
// index.json and stats.json, and the sync that rebuilds them. Active-task and recent-session files
// live in session-mirrors.ts.

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  isUserMessage,
  Layer,
  type MemoryEntry,
  USER_MESSAGE_TAG,
} from '../../../base/memory/entry.js';
import { isAgentWorded } from '../../../base/memory/agent-words.js';
import { dumpFrontmatter } from '../../../base/util/yaml.js';
import { type DatabaseSyncLike, CONSOLIDATION_RUNS_KEPT } from '../../../db/index.js';
import { oncePerStore, type StoreAt } from '../../../db/connect.js';
import { writeBestEffort } from '../../../db/held-writes.js';
import { errorFields, errorMessage, log } from '../../../base/util/log.js';
import {
  type HippoIndex,
  type IndexEntry,
  parseJsonArray,
  INDEX_VERSION,
  parseLastTraceId,
  type ConsolidationRunRow,
  MEMORY_SELECT_COLUMNS,
  type MemoryRow,
  rowToEntry,
  MEMORY_CONFLICT_COLUMNS,
  type MemoryConflictRow,
  rowToMemoryConflict,
} from '../runtime/rows.js';
import type { LegacyStats } from '../../../base/ports/store/reports.js';
import type { MemoryConflict } from '../../../base/ports/store/conflicts.js';
import { conflictToWire } from '../../../base/memory/conflict-wire.js';
import { mirrorDecimal, sameSharedText, serializeEntry } from '../../../base/memory/markdown.js';
import { removeFile, writeFileAtomic } from '../../../host/atomic-write.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { READ_PAGE_ROWS } from '../../../base/util/pages.js';
import { PRIVATE_DIR } from '../../../host/private-dir.js';
import { META_KEY, getMetaNumber } from '../../../db/meta.js';
import { isChatOpen } from './open-chats.js';

const SCORE_DECIMALS = 3;

// Mirrors are derived and rebuildable from the store, so they skip the fsyncs (the cost on Windows)
// and keep the temp-and-rename atomicity.
export function writeMirror(file: string, text: string): void {
  writeFileAtomic(file, text, { durable: false });
}

export function layerDir(root: string, layer: Layer): string {
  return path.join(root, layer);
}

/** Makes the mirror folders on a store's first open in this process; a writer makes its own
 * folder if one goes missing later. */
export function ensureMirrorDirectories(at: StoreAt): void {
  const { hippoRoot } = at;
  oncePerStore(at, 'mirror-folders', () => {
    for (const sub of ['buffer', 'episodic', 'semantic', 'conflicts']) {
      fs.mkdirSync(path.join(hippoRoot, sub), PRIVATE_DIR);
    }
  });
}

const conflictMirrorName = (conflict: MemoryConflict): string => `conflict_${conflict.id}.md`;

function writeConflictMirror(conflictDir: string, conflict: MemoryConflict): void {
  const fm = dumpFrontmatter({ ...conflictToWire(conflict), score: mirrorDecimal(conflict.score) });
  const body = [
    '# Memory Conflict',
    '',
    `- Memory A: ${conflict.memoryAId}`,
    `- Memory B: ${conflict.memoryBId}`,
    `- Reason: ${conflict.reason}`,
    `- Score: ${conflict.score.toFixed(SCORE_DECIMALS)}`,
    `- Status: ${conflict.status}`,
    '',
  ].join('\n');
  writeMirror(path.join(conflictDir, conflictMirrorName(conflict)), `${fm}\n\n${body}`);
}

/** Every open conflict's file, and no other: the full sync's rebuild of the folder. */
function writeAllConflictMirrors(hippoRoot: string, open: readonly MemoryConflict[]): void {
  const conflictDir = path.join(hippoRoot, 'conflicts');
  fs.mkdirSync(conflictDir, PRIVATE_DIR);
  const keep = new Set(open.map(conflictMirrorName));
  for (const conflict of open) writeConflictMirror(conflictDir, conflict);
  for (const existing of fs.readdirSync(conflictDir)) {
    if (existing !== '.gitkeep' && !keep.has(existing)) {
      fs.unlinkSync(path.join(conflictDir, existing));
    }
  }
}

/** The files of `changed` alone: an open conflict's is rewritten, a closed one's removed. */
function writeChangedConflictMirrors(hippoRoot: string, changed: readonly MemoryConflict[]): void {
  if (changed.length === 0) return;
  const conflictDir = path.join(hippoRoot, 'conflicts');
  fs.mkdirSync(conflictDir, PRIVATE_DIR);
  for (const conflict of changed) {
    if (conflict.status === 'open') writeConflictMirror(conflictDir, conflict);
    else removeFile(path.join(conflictDir, conflictMirrorName(conflict)));
  }
}

export function writeMarkdownMirror(
  db: DatabaseSyncLike,
  hippoRoot: string,
  entry: MemoryEntry,
): void {
  writeListedMirror(db, hippoRoot, entry, new Map(), new Set());
}

// Every layer, Trace included: `writeMarkdownMirror` writes any layer, and a stale trace mirror is
// the resurrection channel bootstrapLegacyStore guards against.
const MIRROR_LAYERS = [Layer.Buffer, Layer.Episodic, Layer.Semantic, Layer.Trace] as const;

/** Throws when a file is still there after its delete, so no caller calls the text gone. */
export function removeEntryMirrors(hippoRoot: string, id: string): void {
  for (const layer of MIRROR_LAYERS) {
    const file = path.join(layerDir(hippoRoot, layer), `${id}.md`);
    // Another command can take the file first.
    removeFile(file);
    if (fs.lstatSync(file, { throwIfNoEntry: false })) throw new Error(`${file} is still there`);
  }
}

/** A folder the batch writes into is listed once when this many of its entries sit in other
 * layers and would each probe it: a layer folder can hold every mirror in the store. */
const LISTING_MIN_BATCH = 64;

/** The names in each listed layer folder; a layer with no listing is probed file by file. */
type LayerListing = ReadonlyMap<Layer, ReadonlySet<string>>;

/** Whether the note has no file yet and gets none now: a chat's note waits for the end of its chat,
 * and what the agent said by itself never gets one. A file that is there already is kept up to date. */
function staysOut(db: DatabaseSyncLike, hippoRoot: string, entry: MemoryEntry): boolean {
  const { id, sourceSessionId } = entry;
  const waits = sourceSessionId ? isChatOpen(db, sourceSessionId) : false;
  return (waits || isAgentWorded(entry)) && listEntryMirrorPaths(hippoRoot, id).length === 0;
}

/** writeMarkdownMirror for many entries; returns the ids whose files now hold what their entry
 * shares, or wait. A file that fails is warned about and the rest still land. */
function writeMarkdownMirrors(
  db: DatabaseSyncLike,
  hippoRoot: string,
  entries: Iterable<MemoryEntry>,
): string[] {
  const written: string[] = [];
  writeBestEffort('markdown mirrors', () => {
    const listed = listedLayers(hippoRoot, entries);
    const made = new Set<string>();
    for (const entry of entries) {
      try {
        writeListedMirror(db, hippoRoot, entry, listed, made);
        written.push(entry.id);
      } catch (err) {
        log.warnThenSample(
          'markdown-mirror',
          `${entry.id}.md not refreshed (${errorMessage(err)}); the database write succeeded`,
          errorFields(err),
        );
      }
    }
  });
  return written;
}

/** writeMarkdownMirrors for rows of `db`. A forget in another process removes the row and then its
 * file, and this batch may write that file again after it, so each row gone by now loses it. An id
 * whose file could not be removed is left out of the reply. */
export function writeRowMirrors(
  db: DatabaseSyncLike,
  hippoRoot: string,
  entries: Iterable<MemoryEntry>,
): string[] {
  const written = writeMarkdownMirrors(db, hippoRoot, entries);
  if (written.length === 0) return written;
  const rows = cachedStatement(
    db,
    `SELECT value AS id FROM json_each(?) WHERE NOT EXISTS (SELECT 1 FROM memories WHERE id = value)`,
  ).all(JSON.stringify(written)) as Array<{ id: string }>;
  const gone = new Set(rows.map(({ id }) => id));
  return written.filter(
    (id) =>
      !gone.has(id) || purgeMirrorBestEffort(hippoRoot, { id, isRaw: false, logPrefix: 'mirrors' }),
  );
}

/** A stream of every row lists all four folders; a batch lists only folders it writes into that
 * enough of its entries would probe for a copy left in another layer. */
function listedLayers(hippoRoot: string, entries: Iterable<MemoryEntry>): LayerListing {
  let layers: readonly Layer[] = MIRROR_LAYERS;
  if (Array.isArray(entries)) {
    const inLayer = new Map<Layer, number>();
    for (const entry of entries) inLayer.set(entry.layer, (inLayer.get(entry.layer) ?? 0) + 1);
    layers = [...inLayer]
      .filter(([, n]) => entries.length - n >= LISTING_MIN_BATCH)
      .map(([layer]) => layer);
  }
  return new Map(
    layers.map((layer) => {
      const dir = layerDir(hippoRoot, layer);
      return [layer, new Set(fs.existsSync(dir) ? fs.readdirSync(dir) : [])];
    }),
  );
}

/** writeMarkdownMirror against `listed`: a copy in another layer's folder goes, found in its
 * listing or by a probe, and the entry's own file is replaced in place unless it holds the shared
 * text already, so no crash leaves it missing; `made` holds the folders already made. */
function writeListedMirror(
  db: DatabaseSyncLike,
  hippoRoot: string,
  entry: MemoryEntry,
  listed: LayerListing,
  made: Set<string>,
): void {
  if (staysOut(db, hippoRoot, entry)) return;
  const name = `${entry.id}.md`;
  // A typed message gets no file: the transcript is its source, and a team may commit a mirror.
  const own = isUserMessage(entry) ? null : entry.layer;
  for (const layer of MIRROR_LAYERS) {
    if (layer === own) continue;
    const file = path.join(layerDir(hippoRoot, layer), name);
    if (listed.get(layer)?.has(name) ?? fs.existsSync(file)) removeFile(file);
  }
  if (own === null) return;
  const dir = layerDir(hippoRoot, own);
  if (!made.has(dir)) fs.mkdirSync(dir, PRIVATE_DIR);
  made.add(dir);
  const file = path.join(dir, name);
  const text = serializeEntry(entry);
  // A sleep restamps nearly every strength. Git may track the file, and a rewrite for what one
  // machine counts, or for the CRLF of a Windows checkout, would stop the next pull.
  if (fs.existsSync(file) && sameSharedText(fs.readFileSync(file, 'utf8'), text)) return;
  writeMirror(file, text);
}

// SAFETY: every read cast to this row selects all its keys; scripts/checks/check-row-casts.mjs proves it.
interface FileNameRow {
  readonly name: string;
}

/** Removes the files an earlier release wrote for typed messages; a store with no file reads no row. */
export function removeUserMessageMirrors(hippoRoot: string, db: DatabaseSyncLike): void {
  const files = MIRROR_LAYERS.flatMap((layer) => {
    const dir = layerDir(hippoRoot, layer);
    const names = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    return names.map((name) => ({ name, file: path.join(dir, name) }));
  });
  if (files.length === 0) return;
  const rows = cachedStatement(
    db,
    `SELECT id || '.md' AS name FROM memories WHERE instr(tags_json, ?) > 0`,
  ).all(JSON.stringify(USER_MESSAGE_TAG)) as FileNameRow[];
  const messages = new Set(rows.map((row) => row.name));
  for (const { name, file } of files) {
    if (messages.has(name)) removeFile(file);
  }
}

/** Mirror paths for `id` still on disk, walked like `removeEntryMirrors`, so a failed purge with
 * no reaper to retry it can name the stuck file. */
function listEntryMirrorPaths(hippoRoot: string, id: string): string[] {
  return MIRROR_LAYERS.map((layer) => path.join(layerDir(hippoRoot, layer), `${id}.md`)).filter(
    (file) => fs.existsSync(file),
  );
}

/** The memory whose mirror goes, whether it is raw, and the caller's log prefix. */
interface PurgeMirrorOptions {
  readonly id: string;
  readonly isRaw: boolean;
  readonly logPrefix: string;
}

/** Best-effort mirror purge: retries the unlink once (most failures are transient locks); the
 * reaper only scans `raw_archive`, so a non-raw id's second failure logs the leftover path(s) to
 * delete by hand. Returns true if the mirror ended up purged. */
export function purgeMirrorBestEffort(
  hippoRoot: string,
  { id, isRaw, logPrefix }: PurgeMirrorOptions,
): boolean {
  try {
    removeEntryMirrors(hippoRoot, id);
    return true;
  } catch (firstErr) {
    log.debug(
      `${logPrefix}: mirror cleanup for ${id} failed once, retrying: ${errorMessage(firstErr)}`,
      errorFields(firstErr),
    );
    try {
      removeEntryMirrors(hippoRoot, id);
      return true;
    } catch (secondErr) {
      const msg = errorMessage(secondErr);
      if (isRaw) {
        log.error(
          `${logPrefix}: mirror cleanup failed for ${id} (will retry via reaper on next open): ${msg}`,
          errorFields(secondErr),
        );
      } else {
        const leftover = listEntryMirrorPaths(hippoRoot, id);
        const pathsNote = leftover.length > 0 ? leftover.join(', ') : `${id}.md (path unresolved)`;
        log.error(
          `${logPrefix}: mirror cleanup failed for ${id} - no automatic retry exists for this file, ` +
            `delete it manually: ${pathsNote} (${msg})`,
          errorFields(secondErr),
        );
      }
      return false;
    }
  }
}

/** Derive the current `HippoIndex` from SQLite. Exported for the longmemeval benchmark. */
export function buildIndexFromDb(db: DatabaseSyncLike): HippoIndex {
  const rows = cachedStatement(
    db,
    `SELECT id, created, last_retrieved, strength, layer, tags_json, pinned FROM memories ORDER BY created ASC, id ` +
      `ASC`,
  ).all() as Array<{
    id: string;
    created: string;
    last_retrieved: string;
    strength: number;
    layer: string;
    tags_json: string;
    pinned: number;
  }>;

  const entries: Record<string, IndexEntry> = {};
  for (const row of rows) {
    // SAFETY: layer is only ever written from the Layer enum by this module's own INSERT/UPDATE
    // paths.
    const layer = row.layer as Layer;
    entries[row.id] = {
      id: row.id,
      file: path.join(layer, `${row.id}.md`),
      layer,
      strength: Number(row.strength ?? 0),
      tags: parseJsonArray(row.tags_json, { table: 'memories', id: row.id, column: 'tags_json' }),
      created: row.created,
      last_retrieved: row.last_retrieved,
      pinned: Boolean(row.pinned),
    };
  }

  return { version: INDEX_VERSION, entries, ...readLastRecall(db) };
}

/** The last recall's ids and its trace, the two meta keys saveIndex writes together. */
export function readLastRecall(
  db: DatabaseSyncLike,
): Pick<HippoIndex, 'last_retrieval_ids' | 'last_trace_id'> {
  // Read both lockstep keys in ONE statement: two autocommit SELECTs could straddle a concurrent
  // saveIndex and return a mismatched pair.
  const lockstepRows = cachedStatement(
    db,
    `SELECT key, value FROM meta WHERE key IN ('last_retrieval_ids', 'last_trace_id')`,
  ).all() as Array<{ key: string; value: string }>;
  const lockstep = new Map(lockstepRows.map((r) => [r.key, r.value]));
  return {
    last_retrieval_ids: parseJsonArray(lockstep.get(META_KEY.lastRetrievalIds) ?? '[]', {
      table: 'meta',
      id: META_KEY.lastRetrievalIds,
      column: 'value',
    }),
    last_trace_id: parseLastTraceId(lockstep.get(META_KEY.lastTraceId) ?? ''),
  };
}

export function buildStatsFromDb(db: DatabaseSyncLike): LegacyStats {
  const runs = cachedStatement(
    db,
    `
    SELECT timestamp, decayed, merged, removed FROM (
      SELECT id, timestamp, decayed, merged, removed FROM consolidation_runs ORDER BY timestamp DESC, id DESC LIMIT ?
    ) ORDER BY timestamp ASC, id ASC
  `,
  ).all(CONSOLIDATION_RUNS_KEPT) as ConsolidationRunRow[];

  return {
    total_remembered: getMetaNumber(db, META_KEY.totalRemembered),
    total_recalled: getMetaNumber(db, META_KEY.totalRecalled),
    total_forgotten: getMetaNumber(db, META_KEY.totalForgotten),
    consolidation_runs: runs.map((run) => ({
      timestamp: run.timestamp,
      decayed: run.decayed,
      merged: run.merged,
      removed: run.removed,
    })),
  };
}

/** Write the `index.json` mirror file for an already-derived index. Exported for the longmemeval
 * benchmark. */
export function writeIndexMirror(hippoRoot: string, index: HippoIndex): void {
  writeBestEffort('index.json', () =>
    overwriteInPlace(path.join(hippoRoot, 'index.json'), JSON.stringify(index, null, 2)),
  );
}

function putStatsMirror(hippoRoot: string, stats: LegacyStats): void {
  // A root removed before its deferred write has nothing left to mirror.
  if (!fs.existsSync(hippoRoot)) return;
  overwriteInPlace(path.join(hippoRoot, 'stats.json'), JSON.stringify(stats, null, 2));
}

/** Mirror `stats` to stats.json at once, or, under a store runtime, hold it and write the latest
 * within a second of the last write; the database counters are always current. */
export function writeStatsMirror({ hippoRoot, runtime }: StoreAt, stats: LegacyStats): void {
  const write = (): void => putStatsMirror(hippoRoot, stats);
  if (runtime) runtime.held.writeOrHold(hippoRoot, 'stats.json', write);
  else writeBestEffort('stats.json', write);
}

/** Runs `write` once the current job is done, off the writer's path, as the root's next `what`
 * mirror write; a later call before it runs replaces it. With no store runtime it runs on the
 * next turn of the event loop. */
export function deferMirrorWrite(
  { hippoRoot, runtime }: StoreAt,
  what: string,
  write: () => void,
): void {
  if (runtime) runtime.held.hold(hippoRoot, what, write);
  else setImmediate(() => writeBestEffort(what, write));
}

// A truncate waits for the file's last write to reach the disk, so a file rewritten on every recall
// keeps its blocks.
function overwriteInPlace(file: string, text: string): void {
  const bytes = Buffer.from(text, 'utf8');
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT, 0o666);
  try {
    fs.writeSync(fd, bytes, 0, bytes.length, 0);
    fs.ftruncateSync(fd, bytes.length);
  } finally {
    fs.closeSync(fd);
  }
}

/** Pages through every row by rowid: each file is independent of the others, so row order does
 * not reach the output, and rowid keeps each page a seek (no index covers `created, id`). */
function* pagedMemoryRows(db: DatabaseSyncLike): Generator<MemoryEntry> {
  const page = cachedStatement(
    db,
    `SELECT rowid AS page_rowid, ${MEMORY_SELECT_COLUMNS} FROM memories WHERE rowid > ? ORDER BY rowid LIMIT ?`,
  );
  let after = 0;
  for (;;) {
    const rows = page.all(after, READ_PAGE_ROWS) as Array<MemoryRow & { page_rowid: number }>;
    if (rows.length === 0) return;
    after = rows[rows.length - 1]!.page_rowid;
    yield* rows.map(rowToEntry);
  }
}

export function syncMirrorFiles(at: StoreAt, db: DatabaseSyncLike): void {
  const { hippoRoot } = at;
  writeRowMirrors(db, hippoRoot, pagedMemoryRows(db));
  const open = cachedStatement(
    db,
    `SELECT ${MEMORY_CONFLICT_COLUMNS} FROM memory_conflicts WHERE status = 'open' ORDER BY updated_at DESC, id DESC`,
  ).all() as MemoryConflictRow[];
  writeBestEffort('conflict mirrors', () =>
    writeAllConflictMirrors(hippoRoot, open.map(rowToMemoryConflict)),
  );
  writeStatsMirror(at, buildStatsFromDb(db));
}

/** syncMirrorFiles for a pass that changed only `changed` and the conflicts it stamped
 * `conflictsAt`: every other mirror is already current. */
export function syncChangedMirrors(
  at: StoreAt,
  db: DatabaseSyncLike,
  changed: readonly MemoryEntry[],
  conflictsAt: string,
): void {
  const { hippoRoot } = at;
  writeRowMirrors(db, hippoRoot, changed);
  const conflicts = cachedStatement(
    db,
    `SELECT ${MEMORY_CONFLICT_COLUMNS} FROM memory_conflicts WHERE updated_at = ?`,
  ).all(conflictsAt) as MemoryConflictRow[];
  writeBestEffort('conflict mirrors', () =>
    writeChangedConflictMirrors(hippoRoot, conflicts.map(rowToMemoryConflict)),
  );
  writeStatsMirror(at, buildStatsFromDb(db));
}
