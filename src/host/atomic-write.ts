// One way to replace a file a user or another program depends on: write a temp file beside it, then
// rename over it.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ignoringCodes } from '../base/util/expected-errors.js';
import { errorCode, errorMessage, log, errorFields } from '../base/util/log.js';
import { tempNameFor } from './temp-name.js';

const RENAME_RETRY_MS = 1000;
const WINDOWS_RENAME_REFUSALS = ['EPERM', 'EACCES', 'EBUSY'];
// A rename can be refused where an in-place write still works (a bind-mounted file, a read-only
// folder), so these fall back to one.
const REPLACE_REFUSALS = ['EBUSY', 'EXDEV', 'EACCES', 'EPERM'];
// Matches the usual SYMLOOP_MAX, so a link cycle ends in an error instead of a hang.
const MAX_LINK_HOPS = 40;

/** Windows refuses a rename onto a file another program has open, usually for a moment, so a
 * refusal is retried before it is reported. */
function renameOnto(tmp: string, target: string): void {
  const deadline = Date.now() + RENAME_RETRY_MS;
  const idle = new Int32Array(new SharedArrayBuffer(4));
  for (let pause = 10; ; pause = Math.min(pause * 2, 200)) {
    try {
      fs.renameSync(tmp, target);
      return;
    } catch (err) {
      const transient =
        process.platform === 'win32' &&
        err instanceof Error &&
        WINDOWS_RENAME_REFUSALS.includes(errorCode(err));
      const left = deadline - Date.now();
      if (!transient || left <= 0) throw err;
      Atomics.wait(idle, 0, 0, Math.min(pause, left));
    }
  }
}

/**
 * Where a write to `file` lands: through any symlink, a dangling one included, so a dotfile
 * manager's link survives.
 */
function writeTarget(file: string): string {
  let target = file;
  for (
    let hop = 0;
    hop < MAX_LINK_HOPS && fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink();
    hop++
  ) {
    target = path.resolve(path.dirname(target), fs.readlinkSync(target));
  }
  return unlessGone(target, () => fs.realpathSync(target)) ?? target;
}

/** What `look` answers about `file`, or undefined once another process has removed the file. */
function unlessGone<T>(file: string, look: () => T): T | undefined {
  try {
    return look();
  } catch (err) {
    if (fs.existsSync(file)) throw err;
    return undefined;
  }
}

/** Gives the replacement the old file's exact mode (umask trims the create mode) and, for root,
 * its owner. */
function keepAccess(tmp: string, old: fs.Stats): void {
  fs.chmodSync(tmp, old.mode & 0o777);
  if (process.getuid?.() === 0) fs.chownSync(tmp, old.uid, old.gid);
}

/** Deletes one file; a missing one is fine. Not rmSync: on Windows, Node before 24.14 reports
 * success there and leaves a path with a letter outside ASCII. */
export function removeFile(file: string): void {
  ignoringCodes(['ENOENT'], () => fs.unlinkSync(file));
}

/** Cleanup must not hide the failure that made it necessary, so a cleanup error is logged and
 * the first error stays the one thrown. */
function removeTemp(tmp: string): void {
  try {
    removeFile(tmp);
  } catch (err) {
    log.warn(`could not remove the temporary file ${tmp}: ${errorMessage(err)}`, errorFields(err));
  }
}

/**
 * Flushed before the rename, or a crash soon after could leave the file's name on bytes that never
 * reached the disk.
 */
function writeFlushed(
  tmp: string,
  data: string | Uint8Array,
  old: fs.Stats | undefined,
  opts: WriteOptions,
): void {
  const fd = fs.openSync(tmp, 'w', (old?.mode ?? opts.mode) & 0o777);
  try {
    fs.writeFileSync(fd, data, 'utf8');
    if (old) keepAccess(tmp, old);
    if (opts.durable) fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Stores the rename itself. Windows cannot flush a folder handle, and a failure here costs
 * durability, not content, so it only warns. */
function flushFolder(dir: string): void {
  if (process.platform === 'win32') return;
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    log.warn(
      `could not flush the folder ${dir} to disk after replacing a file in it: ${errorMessage(err)}`,
      errorFields(err),
    );
  }
}

function replaceViaTemp(
  target: string,
  data: string | Uint8Array,
  old: fs.Stats | undefined,
  opts: WriteOptions,
): void {
  const tmp = tempNameFor(target);
  try {
    writeFlushed(tmp, data, old, opts);
    renameOnto(tmp, target);
  } catch (err) {
    removeTemp(tmp);
    throw err;
  }
  if (opts.durable) flushFolder(path.dirname(target));
}

/** The pre-rename write: it truncates first, so it is only the fallback, but it needs just a
 * writable file and keeps hard links together. */
function writeInPlace(target: string, data: string | Uint8Array): void {
  try {
    fs.writeFileSync(target, data, 'utf8');
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    const reason =
      errorCode(err) === 'EBUSY'
        ? 'is in use by another program, so hippo could not replace it; close that program and run the command again'
        : `could not be replaced (${errorCode(err) || err.message})`;
    const wrapped: NodeJS.ErrnoException = new Error(`${target} ${reason}`, { cause: err });
    const { code, errno, syscall }: NodeJS.ErrnoException = err;
    // Callers sort file errors by `code`; a field the cause lacks stays off, as errorCode reads any `code` key.
    if (code !== undefined) wrapped.code = code;
    if (errno !== undefined) wrapped.errno = errno;
    if (syscall !== undefined) wrapped.syscall = syscall;
    throw wrapped;
  }
}

export interface AtomicWriteOptions {
  /** False skips the fsyncs, for derived files that can be rebuilt; a reader still never sees a
   * torn file. */
  readonly durable?: boolean;
  /** The mode a new file is created with, before the umask; a replaced file keeps its own. */
  readonly mode?: number;
  /** False never writes in place: a refused rename throws, for a file other processes read while
   * it is replaced. */
  readonly inPlace?: boolean;
  /** True replaces a read-only file by rename, for a file hippo made itself, which a restrictive
   * umask can leave read-only; by default it is refused, as an in-place write would, so a file its
   * owner protected stays. */
  readonly replaceReadOnly?: boolean;
}

type WriteOptions = Required<Pick<AtomicWriteOptions, 'durable' | 'mode'>>;

/** Replaces `file` through a flushed temp file and a rename, so a reader, or a crash at any
 * point, finds the old content or the new, whole. A file with other hard links, or a rename the
 * platform refuses (logged), is written in place unless `inPlace` is false: a crash mid-write
 * can leave it truncated. */
export function writeFileAtomic(
  file: string,
  data: string | Uint8Array,
  opts: AtomicWriteOptions = {},
): void {
  const write: WriteOptions = { durable: opts.durable !== false, mode: opts.mode ?? 0o666 };
  const inPlace = opts.inPlace !== false;
  const target = writeTarget(file);
  const old = fs.statSync(target, { throwIfNoEntry: false });
  if (old === undefined) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
  } else if (
    opts.replaceReadOnly !== true &&
    (process.platform !== 'win32' || (old.mode & 0o200) === 0)
  ) {
    // A rename would replace a read-only file, so it is refused here. Windows looks only at a read-only
    // one: a look at a file that another writer is replacing can throw EPERM there.
    unlessGone(target, () => fs.accessSync(target, fs.constants.W_OK));
  }
  if (inPlace && old !== undefined && old.nlink > 1) {
    // A rename gives the file a new inode, which would leave the other hard links on the old
    // content.
    writeInPlace(target, data);
    return;
  }
  try {
    replaceViaTemp(target, data, old, write);
  } catch (err) {
    if (!inPlace || !(err instanceof Error) || !REPLACE_REFUSALS.includes(errorCode(err))) {
      throw err;
    }
    log.warn(
      `${target} could not be replaced by a rename (${errorCode(err)}), so it is ` +
        `written in place: not atomic, a crash mid-write can leave it truncated`,
      errorFields(err),
    );
    writeInPlace(target, data);
  }
}

/** Restricts a new owner-only temp file while it is still empty, then fills it and renames it over
 * `file`, so the secret never lands under an inherited or old ACL, or in another hard link's inode. */
export function writeSecretFile(file: string, data: string, restrict: (tmp: string) => void): void {
  const tmp = tempNameFor(file);
  removeFile(tmp);
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      restrict(tmp);
      fs.writeFileSync(fd, data, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    renameOnto(tmp, file);
  } catch (err) {
    removeTemp(tmp);
    throw err;
  }
}
