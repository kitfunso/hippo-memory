// What a project remembers when only its folder names it: one id that tells it apart from every other
// folder of that name, and the names its folder had, so a rename or a move keeps its notes.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isFolderId } from '../base/scope/project-identity.js';
import { HIPPO_DIR } from '../base/util/agent-homes.js';
import { isJsonObject, isJsonString, type JsonValue } from '../base/util/json.js';
import { errorFields, errorMessage, log } from '../base/util/log.js';
import { writeFileAtomic } from './atomic-write.js';
import { tryReadJsonFile } from './json-file.js';
import { ignoreMachineFiles } from './key-gitignore.js';

export const FOLDER_MARKER = 'hippo-folder.json';

/** A folder's id in the shared store, and every folder name it is known to have had. */
export interface FolderNames {
  readonly id: string;
  readonly names: readonly string[];
}

/** Where a folder keeps its marker, and what its own path calls it. */
export interface MarkedFolder {
  /** Where its marker is written: the project's `.hippo`, or its git folder when it has no store. */
  readonly dir: string;
  /** Where the marker stands when `dir` holds none, so an `init` keeps the id its notes carry. */
  readonly orIn: string | null;
  /** The project root whose path the id is made from. */
  readonly root: string;
  readonly name: string;
}

interface Marker extends FolderNames {
  /** The folder that held the marker when it was written; a copy or a move changes it. */
  readonly at: string;
  /** That folder's disk, inode and birth, which a move on one disk keeps and a copy does not. */
  readonly node: string;
}

const isFolderName = (n: JsonValue): n is string =>
  isJsonString(n) && n.trim() !== '' && !/[:/\\\p{Cc}]/u.test(n);

function readMarker(dir: string): Marker | null {
  const held = tryReadJsonFile(path.join(dir, FOLDER_MARKER));
  if (!isJsonObject(held)) return null;
  const { id, at, node, names } = held;
  if (!isJsonString(id) || !isJsonString(at) || !isJsonString(node)) return null;
  if (!isFolderName(id) || !isFolderId(id)) return null;
  return { id, at, node, names: Array.isArray(names) ? names.filter(isFolderName) : [] };
}

/** A disk gives the inode of a deleted folder to the next one, so the birth goes with it. */
function nodeOf(dir: string): readonly [disk: string, folder: string] {
  const stat = fs.statSync(dir, { bigint: true, throwIfNoEntry: false });
  return [String(stat?.dev ?? 0n), `${stat?.ino ?? 0n}-${stat?.birthtimeNs ?? 0n}`];
}

/** When `dir` was made, in epoch milliseconds; 0 where the disk does not say. */
export function folderBornAt(dir: string): number {
  return fs.statSync(dir, { throwIfNoEntry: false })?.birthtimeMs ?? 0;
}

/** Whether `dir` got `marker` by a copy. On one disk its node tells, whichever of the two folders
 * moved; on another disk a move must keep the id, unless the first folder still stands. */
function isCopy(marker: Marker, dir: string): boolean {
  const [disk, folder] = nodeOf(dir);
  const [hadDisk, hadFolder] = marker.node.split(':');
  if (disk === hadDisk) return folder !== hadFolder;
  return marker.at !== dir && readMarker(marker.at)?.id === marker.id;
}

/** The node is in the id because a new folder can take the path of one that is gone. */
function idFromPath({ root, name }: MarkedFolder): string {
  const at = process.platform === 'win32' ? root.toLowerCase() : root;
  const hash = createHash('sha256')
    .update(`${at}\0${nodeOf(root)[1]}`)
    .digest('hex')
    .slice(0, 8);
  return `${name}~${hash}`;
}

function heldMarker({ dir, orIn }: MarkedFolder): readonly [Marker | null, string] {
  const marker = readMarker(dir);
  return marker !== null || orIn === null ? [marker, dir] : [readMarker(orIn), orIn];
}

/** The folder's id and its names, the current one first; `marked` when it kept them before. A copy
 * is a project of its own. */
export function folderNamesOf(folder: MarkedFolder): FolderNames & { readonly marked: boolean } {
  const [marker, dir] = heldMarker(folder);
  const copied = marker !== null && isCopy(marker, dir);
  return {
    id: marker === null || copied ? idFromPath(folder) : marker.id,
    names: [...new Set([folder.name, ...(marker?.names ?? [])])],
    marked: marker !== null,
  };
}

/** Writes the marker when it is missing or says something else. A folder that takes no file keeps
 * the id its path gives. */
export function rememberFolder(folder: MarkedFolder): void {
  // A worktree's link can name a main checkout that has moved, and a write would make it again.
  if (!fs.existsSync(folder.dir)) return;
  const { id, names } = folderNamesOf(folder);
  const now = readMarker(folder.dir);
  // A mounted disk can come back under another number, and an old one hides a later copy.
  const node = nodeOf(folder.dir).join(':');
  const isSame = now?.at === folder.dir && now.node === node && now.id === id;
  if (isSame && now.names.length === names.length) return;
  try {
    // A folder that holds only the Markdown copy has no store that adds the ignore line.
    if (path.basename(folder.dir) === HIPPO_DIR) ignoreMachineFiles(folder.dir);
    const text = `${JSON.stringify({ id, at: folder.dir, node, names }, null, 2)}\n`;
    writeFileAtomic(path.join(folder.dir, FOLDER_MARKER), text);
  } catch (err) {
    log.debug(`folder marker not written: ${errorMessage(err)}`, errorFields(err));
  }
}
