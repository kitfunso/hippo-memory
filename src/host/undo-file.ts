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
  /** The store's write time, even when only a tag named the person and no digest was written. */
  readonly deletedAt?: string;
  readonly names: readonly string[];
  /** The user ids that the delete took out too. */
  readonly ids?: readonly string[];
  /** Set by another command: its files are no delete of a person. */
  readonly project?: string;
  /** True once every store of the run is done. */
  readonly ended: boolean;
  /** Files the run deleted beside its stores; an undo cannot bring them back. */
  readonly filesGone?: readonly string[];
  readonly changes: readonly Change[];
}

/** The folder of a run that starts at `now`; Windows takes no colon in a name. */
export function undoFolder(globalRoot: string, now: Date): string {
  return path.join(globalRoot, 'undo', now.toISOString().replaceAll(':', '-').replace('Z', ''));
}

/** The next file of a run: one more than the highest number in its folder. */
export function nextUndoPath(folder: string): string {
  return path.join(folder, `${Math.max(0, ...undoFilesIn(folder).map(numberOf)) + 1}.json`);
}

const numberOf = (file: string): number => Number(path.basename(file, '.json'));

function undoFilesIn(folder: string): string[] {
  const names = fs.existsSync(folder) ? fs.readdirSync(folder) : [];
  const files = names.filter((name) => /^\d+\.json$/.test(name));
  return files.map((name) => path.join(folder, name)).sort((a, b) => numberOf(a) - numberOf(b));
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
  put(file, undo);
}

// One line for the head and one for each change: a large store's changes do not fit in one string.
function put(file: string, { changes, ...head }: UndoFile): void {
  const lines = [head, ...changes].map((part) => Buffer.from(`${JSON.stringify(part, encode)}\n`));
  writeFileAtomic(file, Buffer.concat(lines), { mode: 0o600, inPlace: false });
}

/** Adds to an undo file what is known only after the delete; its changes and its age stay as they
 * are, for the age says when the file goes. */
export function amendUndoFile(
  file: string,
  { ended, filesGone }: Pick<UndoFile, 'ended'> & Required<Pick<UndoFile, 'filesGone'>>,
): void {
  const { atime, mtime } = fs.statSync(file);
  const undo = readUndoFile(file);
  put(file, { ...undo, ended, filesGone: [...(undo.filesGone ?? []), ...filesGone] });
  fs.utimesSync(file, atime, mtime);
}

/** The undo file at `file`, with bytes and large integers as they were written. */
export function readUndoFile(file: string): UndoFile {
  const bytes = fs.readFileSync(file);
  const lines: string[] = [];
  for (let from = 0, to = 0; from < bytes.length; from = to + 1) {
    const end = bytes.indexOf('\n', from);
    to = end < 0 ? bytes.length : end;
    lines.push(bytes.toString('utf8', from, to));
  }
  const [first = '', ...rest] = lines;
  // SAFETY: hippo wrote this file from an UndoFile, in a folder only its user reads.
  const head = JSON.parse(first, decode) as UndoFile;
  return { ...head, changes: rest.map((line) => JSON.parse(line, decode)) };
}

/** One delete of a person that can be taken back. */
export interface PersonRun {
  readonly folder: string;
  readonly names: readonly string[];
  readonly ids: readonly string[];
  /** The store of each file. */
  readonly stores: readonly string[];
  /** Its undo files, in the order they were written. */
  readonly files: readonly string[];
  /** A stop between two files leaves some of them open, and then the run is open. */
  readonly ended: boolean;
}

export interface PersonRuns {
  /** Newest first. */
  readonly runs: readonly PersonRun[];
  /** Undo files that cannot be read; one of them must not stand in front of the others. */
  readonly unread: readonly string[];
}

function expired(file: string, now: Date): boolean {
  const at = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  return at !== undefined && now.getTime() - at > KEPT_MS;
}

function readable(file: string, unread: string[], now: Date): UndoFile[] {
  try {
    return expired(file, now) ? [] : [readUndoFile(file)];
  } catch (err) {
    // The parser can quote the file, and the file holds the name.
    log.warn(
      `${file} cannot be read`,
      errorFields(err, () => '[not shown]'),
    );
    unread.push(file);
    return [];
  }
}

/** The run folders under the home store, newest first. */
function runFolders(globalRoot: string): string[] {
  const root = path.join(globalRoot, 'undo');
  if (!fs.existsSync(root)) return [];
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const names = entries.filter((entry) => entry.isDirectory()).map(({ name }) => name);
  return names
    .sort()
    .reverse()
    .map((name) => path.join(root, name));
}

/** The undo file of one store of a `hippo projects remove`. */
export interface ProjectUndo {
  readonly file: string;
  readonly undo: UndoFile & { readonly project: string };
}

/** The files of `tenant` that removed a project: newest run first, and in a run the last file first. */
export function projectUndoFiles(globalRoot: string, tenant: string, now: Date) {
  const unread: string[] = [];
  const files = runFolders(globalRoot).flatMap((folder) =>
    undoFilesIn(folder)
      .reverse()
      .flatMap((file) =>
        readable(file, unread, now).flatMap((undo): ProjectUndo[] => {
          const { project } = undo;
          const mine = project !== undefined && undo.tenant === tenant;
          return mine ? [{ file, undo: { ...undo, project } }] : [];
        }),
      ),
  );
  return { files, unread };
}

/** The runs of `tenant` that forgot a person. */
export function personRuns(globalRoot: string, tenant: string, now: Date): PersonRuns {
  const unread: string[] = [];
  const runs = runFolders(globalRoot).flatMap((folder) => {
    const own = undoFilesIn(folder).flatMap((file) =>
      readable(file, unread, now)
        .filter((undo) => undo.project === undefined && undo.tenant === tenant)
        .map((undo) => ({ file, undo })),
    );
    if (own.length === 0) return [];
    const { names, ids = [] } = own[0]!.undo;
    const stores = own.map(({ undo }) => undo.store);
    const files = own.map(({ file }) => file);
    return [{ folder, names, ids, stores, files, ended: own.every(({ undo }) => undo.ended) }];
  });
  return { runs, unread };
}

/** Deletes one undo file, and its folder with the last one. */
export function dropUndoFile(file: string): void {
  removeFile(file);
  ignoringCodes(['ENOTEMPTY', 'ENOENT'], () => fs.rmdirSync(path.dirname(file)));
}

/** Deletes the undo files written more than 7 days before `now`, then each folder left empty.
 * Never throws: it runs ahead of commands that must not stop on it. */
export function dropOldUndoFiles(globalRoot: string, now: Date): void {
  const root = path.join(globalRoot, 'undo');
  try {
    if (!fs.existsSync(root)) return;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const folder = path.join(root, entry.name);
      try {
        dropOldFiles(folder, now);
      } catch (err) {
        log.warn(`could not clean ${folder}: ${errorMessage(err)}`, errorFields(err));
      }
    }
  } catch (err) {
    log.warn(`old undo files stay under ${root}: ${errorMessage(err)}`, errorFields(err));
  }
}

function dropOldFiles(folder: string, now: Date): void {
  for (const name of fs.readdirSync(folder)) {
    const file = path.join(folder, name);
    try {
      if (expired(file, now)) removeFile(file);
    } catch (err) {
      log.warn(`could not clean ${file}: ${errorMessage(err)}`, errorFields(err));
    }
  }
  ignoringCodes(['ENOTEMPTY', 'ENOENT'], () => fs.rmdirSync(folder));
}
