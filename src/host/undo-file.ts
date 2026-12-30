// The undo files of a delete: one folder for each run, one file for each store, under the home store.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Change } from '../base/ports/store/undo.js';
import { ignoringCodes } from '../base/util/expected-errors.js';
import { isJsonObject, type JsonValue } from '../base/util/json.js';
import { errorFields, errorMessage, log } from '../base/util/log.js';
import { removeFile, writeFileAtomic } from './atomic-write.js';
import { PRIVATE_DIR } from './private-dir.js';

const KEPT_MS = 7 * 24 * 60 * 60 * 1000;

/** What one store's delete changed, and whose names it was for. */
export interface UndoFile {
  readonly run: string;
  readonly store: string;
  readonly tenant: string;
  readonly names: readonly string[];
  /** True once every store of the run is done. */
  readonly ended: boolean;
  readonly changes: readonly Change[];
}

/** The folder of a run that starts at `now`; Windows takes no colon in a name. */
export function undoFolder(globalRoot: string, now: Date): string {
  return path.join(globalRoot, 'undo', now.toISOString().replaceAll(':', '-').replace('Z', ''));
}

/** The next file of a run: one more than the highest number in its folder. */
export function nextUndoPath(folder: string): string {
  const names = fs.existsSync(folder) ? fs.readdirSync(folder) : [];
  const taken = names.flatMap((name) => /^(\d+)\.json$/.exec(name)?.[1] ?? []).map(Number);
  return path.join(folder, `${Math.max(0, ...taken) + 1}.json`);
}

const isInteger = (value: JsonValue | bigint | Uint8Array): value is bigint =>
  typeof value === 'bigint';

// A tagged object stands for each value JSON would lose: bytes, integers and infinite reals.
function encode(_key: string, value: JsonValue | bigint | Uint8Array) {
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString('base64') };
  if (isInteger(value)) return { $int: String(value) };
  return value === Infinity || value === -Infinity ? { $real: String(value) } : value;
}

function decode(_key: string, value: JsonValue) {
  if (!isJsonObject(value)) return value;
  if ('$int' in value) return BigInt(String(value.$int));
  if ('$bytes' in value) return new Uint8Array(Buffer.from(String(value.$bytes), 'base64'));
  return '$real' in value ? Number(value.$real) : value;
}

/** Writes a new undo file, flushed and then renamed into place; an existing one is an error. */
export function writeUndoFile(file: string, undo: UndoFile): void {
  if (fs.existsSync(file)) throw new Error(`${file} exists; an undo file is never written over`);
  fs.mkdirSync(path.dirname(file), PRIVATE_DIR);
  writeFileAtomic(file, JSON.stringify(undo, encode), { mode: 0o600, inPlace: false });
}

/** The undo file at `file`, with bytes and large integers as they were written. */
export function readUndoFile(file: string): UndoFile {
  // SAFETY: hippo wrote this file from an UndoFile, in a folder only its user reads.
  return JSON.parse(fs.readFileSync(file, 'utf8'), decode) as UndoFile;
}

/** Deletes the undo files written more than 7 days before `now`, then each folder left empty.
 * Never throws: it runs ahead of commands that must not stop on it. */
export function dropOldUndoFiles(globalRoot: string, now: Date): void {
  const root = path.join(globalRoot, 'undo');
  try {
    if (!fs.existsSync(root)) return;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) dropOldFiles(path.join(root, entry.name), now);
    }
  } catch (err) {
    log.warn(`old undo files stay under ${root}: ${errorMessage(err)}`, errorFields(err));
  }
}

function dropOldFiles(folder: string, now: Date): void {
  for (const name of fs.readdirSync(folder)) {
    const file = path.join(folder, name);
    const at = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    if (at !== undefined && now.getTime() - at > KEPT_MS) removeFile(file);
  }
  ignoringCodes(['ENOTEMPTY', 'ENOENT'], () => fs.rmdirSync(folder));
}
