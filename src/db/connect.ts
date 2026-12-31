import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ConflictError } from '../base/errors/api-errors.js';
import { cleanupArchivedMirrors } from './raw-archive-mirror-cleanup.js';
import { errorCode, errorFields, errorMessage, log } from '../base/util/log.js';
import { DatabaseSync, type DatabaseSyncLike } from './sqlite.js';
import { DEFAULT_BUSY_WAIT_MS, execWithBusyRetry, isSqliteIoError } from './busy.js';
import {
  type OpenFacts,
  currentStoreFacts,
  importLegacyVectors,
  runMigrations,
  settledStoreFacts,
} from './migrate.js';
import { autoCheckpointPages } from './wal-checkpointer.js';
import { storeKey, type SnapshotCheck, type StoreRuntime } from './store-runtime.js';
import { StoreDiskFullError } from '../base/errors/store-open.js';
import { StoreBusyError } from '../base/util/store-blocked.js';
import { PRIVATE_DIR } from '../host/private-dir.js';
import { removeFile } from '../host/atomic-write.js';
import { ensureKeyGitignored, ignoreMachineFiles } from '../host/key-gitignore.js';

export function getHippoDbPath(hippoRoot: string): string {
  return path.join(hippoRoot, 'hippo.db');
}

/** A store's folder and the runtime its opens run under; undefined runs every open step on every
 * open. */
export interface StoreAt {
  readonly hippoRoot: string;
  readonly runtime: StoreRuntime | undefined;
}

export interface OpenAt extends StoreAt {
  readonly globalRoot: string;
}

/** Runs `step` on the store unless it already ran to the end under the store's runtime; a throw
 * leaves it due, and with no runtime it always runs. */
export function oncePerStore(
  { hippoRoot, runtime }: StoreAt,
  name: string,
  step: () => void,
): void {
  const key = storeKey(hippoRoot);
  if (runtime?.hasRun(key, name)) return;
  step();
  runtime?.markRun(key, name);
}

// Owner-only on create; SQLite gives the WAL and SHM files the db's mode. Existing paths keep
// theirs, with one warning.
function createStoreFilesOwnerOnly(at: StoreAt): void {
  const { hippoRoot } = at;
  // A stat, not a failed exclusive open, is what an existing store costs on every connection.
  if (fs.existsSync(getHippoDbPath(hippoRoot))) {
    oncePerStore(at, 'mode-check', () => {
      warnWideModes(hippoRoot);
      ignoreMachineFiles(hippoRoot);
    });
    return;
  }
  fs.mkdirSync(hippoRoot, PRIVATE_DIR);
  ensureKeyGitignored(hippoRoot);
  ignoreMachineFiles(hippoRoot);
  try {
    fs.closeSync(fs.openSync(getHippoDbPath(hippoRoot), 'wx', 0o600));
    at.runtime?.forget(storeKey(hippoRoot));
  } catch (err) {
    if (errorCode(err) !== 'EEXIST') throw err;
  }
}

// Windows reports no owner-only bits, so only a POSIX mode can be too wide.
function warnWideModes(hippoRoot: string): void {
  if (process.platform === 'win32') return;
  const wide = [
    { file: hippoRoot, limit: 0o700 },
    { file: getHippoDbPath(hippoRoot), limit: 0o600 },
  ].filter(({ file, limit }) => (fs.statSync(file).mode & 0o777 & ~limit) !== 0);
  if (wide.length > 0 && !keepsModes(hippoRoot)) return;
  for (const { file, limit } of wide) {
    const mode = (fs.statSync(file).mode & 0o777).toString(8);
    log.once(
      `store-mode:${file}`,
      'warn',
      `${file} has mode ${mode}, wider than ${limit.toString(8)}; run chmod ${limit.toString(8)} ${file}`,
    );
  }
}

/** False on a mount with fixed modes, such as WSL's /mnt/c, where the chmod it names does nothing. */
function keepsModes(folder: string): boolean {
  const probe = path.join(folder, `.mode-probe-${process.pid}`);
  try {
    fs.closeSync(fs.openSync(probe, 'wx', 0o600));
    return (fs.statSync(probe).mode & 0o077) === 0;
  } catch (err) {
    log.debug(`mode probe failed: ${errorMessage(err)}`, errorFields(err));
    return true;
  } finally {
    removeFile(probe);
  }
}

// The probe read whether an archived row's mirror waits for cleanup, so a clean archive costs no
// scan; a failed unlink leaves its row uncleaned, and the next open retries it.
function sweepArchivedMirrorsIfDue(
  hippoRoot: string,
  db: DatabaseSyncLike,
  pending: boolean | undefined,
): void {
  if (pending !== false) cleanupArchivedMirrors(hippoRoot, db);
}

const SCHEMA_STEP = 'schema';

// Connections behind the read-only gate, so a read can still make the temp tables it needs.
const gated = new WeakSet<DatabaseSyncLike>();

/** Whether `db` is behind the write gate, so it refuses every write. */
export function isReadOnlyHandle(db: DatabaseSyncLike): boolean {
  return gated.has(db);
}

/** Runs `fn` with the gate open on `db`: a temp table lives in no store file. */
export function withTempTables<T>(db: DatabaseSyncLike, fn: () => T): T {
  if (!gated.has(db)) return fn();
  db.exec('PRAGMA query_only = OFF');
  try {
    return fn();
  } finally {
    db.exec('PRAGMA query_only = ON');
  }
}

/** Makes the next connection under `runtime` prove this store's schema again; `hippo init` calls
 * it because it is the explicit ask to set a store up. */
export function reproveStoreSchema({ hippoRoot, runtime }: StoreAt): void {
  runtime?.forget(storeKey(hippoRoot), SCHEMA_STEP);
}

// Once the runtime has proven a store's schema, a new connection re-reads only the two version
// stamps and the binary floor: a migration by another process moves a stamp and sends the open down
// the full path.
function settleSchema(db: DatabaseSyncLike, at: OpenAt, busyWaitMs: number): OpenFacts | null {
  const { hippoRoot, runtime, globalRoot } = at;
  if (runtime?.hasRun(storeKey(hippoRoot), SCHEMA_STEP)) {
    const settled = settledStoreFacts(db);
    if (settled) {
      // An older binary can still write embeddings.json beside a store this process has proven.
      importLegacyVectors(db, hippoRoot);
      return settled;
    }
  }
  const facts = runMigrations(db, { hippoRoot, globalRoot }, busyWaitMs);
  oncePerStore(at, SCHEMA_STEP, () => undefined);
  return facts;
}

/** Refuses every write on `db`; only withTempTables opens it again, and only for a temp table. */
export function shutWriteGate(db: DatabaseSyncLike): void {
  db.exec('PRAGMA query_only = ON');
  gated.add(db);
}

// Shut after the schema step.
function closeGate(db: DatabaseSyncLike, facts: OpenFacts | null): OpenedDb {
  shutWriteGate(db);
  return { db, facts };
}

/** Runs `fn` on an empty database in memory, which belongs to no store, and closes it. */
export function withMemoryDb<T>(fn: (db: DatabaseSyncLike) => T): T {
  const db = new DatabaseSync(':memory:');
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

// A read-only open never makes a store, so a missing one reads as an empty one held in memory.
function emptyReadOnlyStore(busyWaitMs: number): OpenedDb {
  const db = new DatabaseSync(':memory:');
  try {
    return closeGate(db, runMigrations(db, undefined, busyWaitMs));
  } catch (error) {
    db.close();
    throw error;
  }
}

const READER_MMAP = `PRAGMA mmap_size = ${512 * 1024 * 1024}`;

// A store with a WAL opens read-only, whose close folds no frame into hippo.db; null sends a store
// with no WAL, or one behind the schema, down the read-write path.
function walReadOnlyStore(hippoRoot: string, busyWaitMs: number): OpenedDb | null {
  const file = getHippoDbPath(hippoRoot);
  if (!fs.existsSync(`${file}-wal`)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  let facts: OpenFacts | null;
  try {
    db.exec(`PRAGMA busy_timeout = ${busyWaitMs}`);
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(READER_MMAP);
    facts = currentStoreFacts(db);
    if (facts !== null) return closeGate(db, facts);
  } catch (error) {
    db.close();
    throw error;
  }
  db.close();
  return null;
}

const READ_WRITE_GATE = 'read-only-via-read-write';
const SEALED_BEHIND =
  'has a schema older than this hippo, and a read-only request does not migrate it; run any hippo command there once';
const sealedHandles = new WeakSet<DatabaseSyncLike>();

/** A read-only connection to a database file that is no store's own, such as a backup. It leaves no
 * new file beside one that has no `-wal`. */
export const openFileReadOnly = (file: string): DatabaseSyncLike =>
  new DatabaseSync(fs.existsSync(`${file}-wal`) ? file : immutableFileUri(file), {
    readOnly: true,
  });

export function isSealedHandle(db: DatabaseSyncLike): boolean {
  return sealedHandles.has(db);
}

interface FileStamp {
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
}

const HEADER_SQL =
  'SELECT * FROM pragma_schema_version, pragma_user_version, pragma_page_count, ' +
  'pragma_freelist_count, pragma_application_id';

function headerOn(db: DatabaseSyncLike): string {
  return JSON.stringify(db.prepare(HEADER_SQL).get());
}

function headerOf(file: string): string {
  const db = new DatabaseSync(immutableFileUri(file), { readOnly: true });
  try {
    return headerOn(db);
  } finally {
    db.close();
  }
}

function stampOf(file: string): FileStamp | undefined {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  const { size, mtimeNs, ctimeNs, dev, ino } = stat;
  return { size, mtimeNs, ctimeNs, dev, ino };
}

function sameStamp(a: FileStamp, b: FileStamp | undefined): boolean {
  return (
    b !== undefined &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.dev === b.dev &&
    a.ino === b.ino
  );
}

/** The longest file-time tick a sealed open allows for: a 10 ms Linux tick (HZ 100) and the
 * 15.6 ms default Windows timer fit inside it. */
const FILE_TICK_MS = 16;
const SETTLE_TRIES = 4;
const pause = new Int32Array(new SharedArrayBuffer(4));

// A same-size write inside the tick of the file's last write keeps every time, so a stamp taken in
// that tick could not see it: wait the tick out, and stamp again when a write lands meanwhile.
function settledStampOf(file: string): FileStamp | undefined {
  for (let tries = 0; tries < SETTLE_TRIES; tries++) {
    const stamp = stampOf(file);
    if (stamp === undefined) return undefined;
    const left = Number(stamp.mtimeNs / 1_000_000n) + FILE_TICK_MS - Date.now();
    if (left <= 0) return stamp;
    Atomics.wait(pause, 0, 0, Math.min(left, FILE_TICK_MS));
    if (sameStamp(stamp, stampOf(file))) return stamp;
  }
  throw new StoreBusyError();
}

function heldStill(file: string, before: FileStamp): SnapshotCheck {
  return () => !fs.existsSync(`${file}-wal`) && sameStamp(before, stampOf(file));
}

function sameSidePresence(file: string, wal: boolean, shm: boolean): SnapshotCheck {
  return () => fs.existsSync(`${file}-wal`) === wal && fs.existsSync(`${file}-shm`) === shm;
}

function sameHeader(file: string, before: FileStamp, header: string): SnapshotCheck {
  return () => {
    try {
      return headerOf(file) === header;
    } catch (err) {
      if (sameStamp(before, stampOf(file))) throw err;
      return false;
    }
  };
}

const UNC_SERVER = /^\\\\(?:\?\\UNC\\)?([^\\?]+)\\/i;

function immutableFileUri(file: string): string {
  const server = process.platform === 'win32' ? UNC_SERVER.exec(file)?.[1] : undefined;
  const share = server === undefined ? '' : `//${encodeURIComponent(server)}`;
  return `file://${share}${pathToFileURL(file).pathname}?immutable=1`;
}

function sealedStore(
  hippoRoot: string,
  runtime: StoreRuntime | undefined,
  busyWaitMs: number,
): OpenedDb {
  const opened = sealedOpen(hippoRoot, runtime, busyWaitMs);
  sealedHandles.add(opened.db);
  return opened;
}

function sealedOpen(
  hippoRoot: string,
  runtime: StoreRuntime | undefined,
  busyWaitMs: number,
): OpenedDb {
  const file = getHippoDbPath(hippoRoot);
  // Only a closed store's open trusts the stamp, so only it waits.
  const before = fs.existsSync(`${file}-wal`) ? stampOf(file) : settledStampOf(file);
  if (before === undefined) return emptyReadOnlyStore(busyWaitMs);
  const live = fs.existsSync(`${file}-wal`);
  const shm = fs.existsSync(`${file}-shm`);
  if (live !== shm) {
    runtime?.noteSnapshot(sameSidePresence(file, live, shm));
    throw new StoreBusyError();
  }
  if (!live) runtime?.noteSnapshot(heldStill(file, before));
  const db = new DatabaseSync(live ? file : immutableFileUri(file), { readOnly: true });
  try {
    if (!live) runtime?.noteSnapshot(sameHeader(file, before, headerOn(db)));
    db.exec(`PRAGMA busy_timeout = ${busyWaitMs}`);
    db.exec('PRAGMA foreign_keys = ON');
    if (live) db.exec(READER_MMAP);
    const facts = currentStoreFacts(db);
    if (facts === null) throw new ConflictError(`${hippoRoot} ${SEALED_BEHIND}`);
    return closeGate(db, facts);
  } catch (error) {
    db.close();
    throw error;
  }
}

// A missing store reads as empty and one mid-WAL without a checkpoint at close. The first open picks
// for the runtime, since its read-write connection makes the WAL a later open would find.
function readOnlyStore(at: StoreAt, busyWaitMs: number): OpenedDb | null {
  const { hippoRoot, runtime } = at;
  if (runtime?.sealed) return sealedStore(hippoRoot, runtime, busyWaitMs);
  if (!fs.existsSync(getHippoDbPath(hippoRoot))) return emptyReadOnlyStore(busyWaitMs);
  if (runtime?.hasRun(storeKey(hippoRoot), READ_WRITE_GATE)) return null;
  const opened = walReadOnlyStore(hippoRoot, busyWaitMs);
  if (opened === null) runtime?.markRun(storeKey(hippoRoot), READ_WRITE_GATE);
  return opened;
}

// SQLite opens a store at rest only where it can make the WAL files beside it.
function canMakeWal(hippoRoot: string): boolean {
  try {
    fs.accessSync(hippoRoot, fs.constants.W_OK);
    return true;
  } catch (err) {
    log.debug(`${hippoRoot} takes no new files: ${errorMessage(err)}`, errorFields(err));
    return false;
  }
}

// Each open maps a 32 KB shared-memory file; on a disk without room for it SQLite says only
// "disk I/O error".
const OPEN_NEEDS_BYTES = 64 * 1024;

export function namedDiskFull<E>(error: E, hippoRoot: string): E | StoreDiskFullError {
  if (!isSqliteIoError(error)) return error;
  try {
    const { bavail, bsize } = fs.statfsSync(hippoRoot);
    const isFull = bavail * bsize < OPEN_NEEDS_BYTES;
    return isFull ? new StoreDiskFullError(hippoRoot, { cause: error }) : error;
  } catch (err) {
    // The folder or its drive can be gone as well, and the first error says more.
    log.debug(`free space at ${hippoRoot} is unknown: ${errorMessage(err)}`, errorFields(err));
    return error;
  }
}

/** A store at rest in a folder this process may not write, as a sandbox's home is. */
function isUnwritable(hippoRoot: string): boolean {
  const file = getHippoDbPath(hippoRoot);
  return fs.existsSync(file) && !fs.existsSync(`${file}-wal`) && !canMakeWal(hippoRoot);
}

/**
 * A connection with what its own open's probe read; facts go stale with the next statement, so a
 * handle made by an earlier call carries null.
 */
export interface OpenedDb {
  readonly db: DatabaseSyncLike;
  readonly facts: OpenFacts | null;
  /** The request's own handle again: its first open already ran the once-per-open steps. */
  readonly reused?: boolean;
}

/**
 * A new connection with the store's pragmas and migrations applied and the mirror cleanup run when
 * it is due; the caller owns and closes it. `busyWaitMs` is the default lock wait when unset. An
 * open with no session takes this path; a session's first open on a store does too.
 */
export function connectWithFacts(at: OpenAt, busyWaitMs: number = DEFAULT_BUSY_WAIT_MS): OpenedDb {
  const { hippoRoot } = at;
  if (isUnwritable(hippoRoot)) return sealedStore(hippoRoot, at.runtime, busyWaitMs);
  const readOnly = at.runtime?.readOnly === true;
  const settled = readOnly ? readOnlyStore(at, busyWaitMs) : null;
  if (settled !== null) return settled;
  // A read-only open leaves the store's .gitignore alone.
  if (!readOnly) createStoreFilesOwnerOnly(at);
  const db = new DatabaseSync(getHippoDbPath(hippoRoot));
  try {
    db.exec(`PRAGMA busy_timeout = ${busyWaitMs}`);
    execWithBusyRetry(db, 'PRAGMA journal_mode = WAL', busyWaitMs);
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec(
      `PRAGMA wal_autocheckpoint = ${autoCheckpointPages(getHippoDbPath(hippoRoot), at.runtime)}`,
    );
    db.exec('PRAGMA foreign_keys = ON');
    // Without it a forgotten text stays in the file's free pages until a later write takes them.
    db.exec('PRAGMA secure_delete = ON');
    const facts = settleSchema(db, at, busyWaitMs);
    if (readOnly) {
      db.exec(READER_MMAP);
      return closeGate(db, facts);
    }
    // Orphan mirrors of archived raw rows go here; a filesystem failure must not block the open.
    try {
      sweepArchivedMirrorsIfDue(hippoRoot, db, facts?.archivePending);
    } catch (cleanupErr) {
      log.error(
        `openHippoDb: cleanupArchivedMirrors failed (non-fatal): ${errorMessage(cleanupErr)}`,
        errorFields(cleanupErr),
      );
    }
    return { db, facts };
  } catch (error) {
    try {
      db.close();
    } catch (closeErr) {
      log.error(
        `openHippoDb: closing the handle after a failed open failed: ${errorMessage(closeErr)}`,
        errorFields(closeErr),
      );
    }
    throw namedDiskFull(error, hippoRoot);
  }
}
