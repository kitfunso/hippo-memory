import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { errorCode, errorFields, errorMessage, log } from '../base/util/log.js';
import { StoreBusyError } from '../base/util/store-blocked.js';

const COPY_ATTEMPTS = 2;
const COPY_PREFIX = 'hippo-sealed-';

interface FileStamp {
  readonly size: bigint;
  readonly mtimeNs: bigint;
}

interface StoreStamp {
  readonly db: FileStamp;
  readonly wal: FileStamp | null;
  readonly shm: boolean;
}

interface Copy {
  readonly dir: string;
  readonly file: string;
  readonly stamp: StoreStamp;
}

/** Turns a copied store into one file a read-only open leaves as it is. */
export type FoldCopy = (file: string) => void;

/** The file a sealed reader opens, and whether it is a private copy. */
export interface SealedSource {
  readonly file: string;
  readonly copy: boolean;
}

function fileStamp(file: string): FileStamp | null {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat === undefined ? null : { size: stat.size, mtimeNs: stat.mtimeNs };
}

function stampOf(file: string): StoreStamp | null {
  const db = fileStamp(file);
  if (db === null) return null;
  return { db, wal: fileStamp(`${file}-wal`), shm: fs.existsSync(`${file}-shm`) };
}

function sameFile(a: FileStamp | null, b: FileStamp | null): boolean {
  if (a === null || b === null) return a === b;
  return a.size === b.size && a.mtimeNs === b.mtimeNs;
}

function sameStamp(a: StoreStamp, b: StoreStamp | null): boolean {
  return b !== null && sameFile(a.db, b.db) && sameFile(a.wal, b.wal) && a.shm === b.shm;
}

function removed(dir: string): boolean {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  } catch (err) {
    log.warn(
      `sealed reader: copy ${dir} stays until the reader closes: ${errorMessage(err)}`,
      errorFields(err),
    );
    return false;
  }
}

function copyFiles(file: string, stamp: StoreStamp, copied: string): boolean {
  try {
    fs.copyFileSync(file, copied);
    if (stamp.wal !== null) fs.copyFileSync(`${file}-wal`, `${copied}-wal`);
    return true;
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return false;
    throw err;
  }
}

/** The private copies one sealed runtime reads, since SQLite makes a -shm, and a -wal on a closed
 * WAL store, for a read-only open that finds either missing; one copy per store file, dropped when
 * its store moves on and all of them at clear. */
export class SealedCopies {
  readonly #copies = new Map<string, Copy>();
  readonly #kept = new Set<string>();

  /** The live file while its -wal and -shm both exist; else a copy whose store held still while it
   * was copied, made again when the store has moved since. Busy after a second copy that moved. */
  sourceFor(file: string, fold: FoldCopy): SealedSource {
    for (let attempt = 0; attempt < COPY_ATTEMPTS; attempt++) {
      const before = stampOf(file);
      if (before === null) continue;
      if (before.wal !== null && before.shm) return { file, copy: false };
      const held = this.#copies.get(file);
      if (held !== undefined && sameStamp(held.stamp, before)) {
        return { file: held.file, copy: true };
      }
      const made = this.#copyOf(file, before, fold);
      if (made === null) continue;
      this.#replace(file, made);
      return { file: made.file, copy: true };
    }
    throw new StoreBusyError();
  }

  /** Removes every copy; a copy a reader still holds open is logged and left behind. */
  clear(): void {
    for (const copy of this.#copies.values()) this.#kept.add(copy.dir);
    this.#copies.clear();
    for (const dir of this.#kept) if (removed(dir)) this.#kept.delete(dir);
  }

  #copyOf(file: string, before: StoreStamp, fold: FoldCopy): Copy | null {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), COPY_PREFIX));
    const copied = path.join(dir, path.basename(file));
    try {
      if (copyFiles(file, before, copied) && sameStamp(before, stampOf(file))) {
        fold(copied);
        return { dir, file: copied, stamp: before };
      }
    } catch (err) {
      removed(dir);
      throw err;
    }
    removed(dir);
    return null;
  }

  #replace(file: string, made: Copy): void {
    const old = this.#copies.get(file);
    this.#copies.set(file, made);
    if (old !== undefined && !removed(old.dir)) this.#kept.add(old.dir);
  }
}
