// The messages the user typed to Claude Code, for the rule page. A message from a project that said
// no never leaves this file.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isObjectLike, isStringValue } from '../../base/session/capture-contract.js';
import { isFileSystemError } from '../../base/util/expected-errors.js';
import { tryParseJson } from '../../base/util/json.js';
import { errorClassFields, log } from '../../base/util/log.js';
import { redactSecretsWide } from '../../base/util/secret-detect.js';
import {
  deletedFolder,
  folderMark,
  type Message,
  type RulePage,
} from '../../domain/rule-page/page.js';
import { isSharedStore, loadConfig } from '../../host/config-file.js';
import { jsonlLines } from '../../host/jsonl-lines.js';
import {
  findHippoStoreDir,
  mainCheckoutStoreDir,
  resolveProjectIdentity,
} from '../../host/project-identity.js';
import { sharedId } from '../../base/scope/project-identity.js';
import { isLogLine, proseOnly, withoutBold } from './extract.js';
import { scrubForSharing } from './share-scrub.js';
import { claudeSessionFiles, humanUserText, queuedPromptAsUserLine } from './transcript.js';

export type LeftOutReason =
  | 'saving is off'
  | 'shared store'
  | 'settings hippo cannot read'
  | 'folder is gone';

export interface TypedHistory {
  /** Oldest first. */
  readonly messages: readonly Message[];
  readonly unreadFiles: readonly string[];
  /** Folders with a typed message that was left out, counted by reason. */
  readonly leftOut: ReadonlyMap<LeftOutReason, number>;
  /** Every deleted folder seen, with or without a new message. */
  readonly folders: readonly string[];
}

/** `gone` marks a folder that is deleted and lies in no project. */
type Place =
  | { readonly project: string | null; readonly gone: boolean }
  | { readonly leftOut: LeftOutReason };

function placeOf(cwd: string): Place {
  // A relative or empty folder would be read as the folder of this process.
  if (!path.isAbsolute(cwd)) return { leftOut: 'folder is gone' };
  try {
    const project = sharedId(resolveProjectIdentity(cwd)) || null;
    for (const store of [findHippoStoreDir(cwd), mainCheckoutStoreDir(cwd)]) {
      if (store && isSharedStore(store)) return { leftOut: 'shared store' };
      if (store && !loadConfig(store).capture.userMessages) return { leftOut: 'saving is off' };
    }
    if (project === null && !fs.existsSync(cwd)) {
      return { project: deletedFolder(cwd), gone: true };
    }
    return { project, gone: false };
  } catch (error) {
    // Settings or a link that hippo cannot read count as off.
    log.warn('rules: one folder is left out, its settings cannot be read', errorClassFields(error));
    return { leftOut: 'settings hippo cannot read' };
  }
}

/** `folder` is the deleted one in a build of deleted folders. */
type Choice =
  | { readonly project: string | null; readonly folder: string }
  | { readonly cwd: string; readonly leftOut: LeftOutReason };

/** What one message gets from the folder its session started in and the folder of its line; null
 * for a live folder's message in a build of deleted folders. */
function choose(
  start: string,
  cwd: string,
  placeFor: (folder: string) => Place,
  deletedFolders: boolean,
): Choice | null {
  const first = placeFor(start);
  if ('leftOut' in first) return { cwd: start, leftOut: first.leftOut };
  const place = placeFor(cwd);
  if ('leftOut' in place) return { cwd, leftOut: place.leftOut };
  const gone = first.gone || place.gone;
  const folder = first.gone ? start : cwd;
  if (gone && !deletedFolders) return { cwd: folder, leftOut: 'folder is gone' };
  // A line typed in home names no project, so it takes the deleted folder its session started in.
  const project = place.project ?? (first.gone ? first.project : null);
  return gone === deletedFolders ? { project, folder } : null;
}

/** What one page has read of deleted folders. */
type DeletedMarks = Pick<RulePage, 'deletedRead' | 'deletedReadTo'>;

interface ScanOptions {
  readonly deletedFolders?: boolean;
  /** The marks of the page of each project; without it, `since` is the mark of all folders. */
  readonly marks?: (project: string | null) => DeletedMarks | undefined;
  readonly onProgress?: (done: number, of: number) => void;
}

interface Wanted {
  readonly since: string | null;
  readonly began: string;
  readonly deletedFolders: boolean;
}

/** The choice for a line that this scan wants, else null. */
function wanted(
  typed: TypedLine,
  start: string,
  placeFor: (folder: string) => Place,
  { since, began, deletedFolders }: Wanted,
): Choice | null {
  if (typed.at > began) return null;
  const old = since !== null && typed.at <= since;
  if (old && !deletedFolders) return null;
  const choice = choose(start, typed.cwd, placeFor, deletedFolders);
  if (choice === null || !old) return choice;
  return 'leftOut' in choice ? null : choice;
}

function placesOnce(): (cwd: string) => Place {
  const places = new Map<string, Place>();
  return (cwd) => {
    const place = places.get(cwd) ?? placeOf(cwd);
    places.set(cwd, place);
    return place;
  };
}

interface TypedLine {
  readonly at: string;
  readonly session: string | null;
  readonly cwd: string;
  readonly text: string;
}

// ISO 8601 has more than one form for a moment, and the history compares and saves times as text.
const inOneForm = (at: string): string => new Date(at).toISOString();

/** What a person typed on one session line, by the rules capture uses; null for any other line. */
function typedLine(line: string): TypedLine | null {
  if (!line.includes('"type":"user"') && !line.includes('queued_command')) return null;
  const parsed: unknown = tryParseJson(line);
  if (!isObjectLike(parsed)) return null;
  const entry = queuedPromptAsUserLine(parsed);
  if (entry.type !== 'user' || !isObjectLike(entry.message)) return null;
  const text = humanUserText(entry, entry.message);
  const at = 'timestamp' in entry ? entry.timestamp : undefined;
  // A time that is no date would be saved as `readTo`, and the page could not be read again.
  if (!text || !isStringValue(at) || Number.isNaN(Date.parse(at))) return null;
  const session = 'sessionId' in entry ? entry.sessionId : undefined;
  return {
    at: inOneForm(at),
    session: isStringValue(session) ? session : null,
    cwd: isStringValue(entry.cwd) ? entry.cwd : '',
    text,
  };
}

/** The folder that a session line names, on a line of any kind. */
function folderOf(line: string): string | undefined {
  const parsed: unknown = tryParseJson(line);
  if (!isObjectLike(parsed) || !('cwd' in parsed)) return undefined;
  return isStringValue(parsed.cwd) ? parsed.cwd : undefined;
}

// Masked whole, with bold out, before a line goes: that line can hold the name of a key.
const ownWords = (message: string): string =>
  proseOnly(scrubForSharing(redactSecretsWide(withoutBold(message))), isLogLine)
    .replace(/\n{3,}/g, '\n\n')
    .trim();

function tally(reasons: Iterable<LeftOutReason>): Map<LeftOutReason, number> {
  const counts = new Map<LeftOutReason, number>();
  for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return counts;
}

// Older versions saved a mark as the session file wrote it.
const comparable = ({ deletedRead, deletedReadTo }: DeletedMarks): DeletedMarks => ({
  deletedRead:
    deletedRead &&
    Object.fromEntries(Object.entries(deletedRead).map(([to, at]) => [to, inOneForm(at)])),
  deletedReadTo: deletedReadTo && inOneForm(deletedReadTo),
});

/** The marks of earlier builds, by project, each made once. */
function marksOf(
  saved: ScanOptions['marks'],
  after: string | null,
): (project: string | null) => DeletedMarks {
  if (saved === undefined) return () => ({ deletedReadTo: after ?? undefined });
  const made = new Map<string | null, DeletedMarks>();
  return (project) => {
    const marks = made.get(project) ?? comparable(saved(project) ?? {});
    made.set(project, marks);
    return marks;
  };
}

/** Every message typed after `since` and before this scan began, in live folders or, with
 * `deletedFolders`, in deleted ones; `onProgress` is told after each session file. */
export async function typedHistory(
  since: string | null,
  { deletedFolders = false, marks, onProgress }: ScanOptions = {},
): Promise<TypedHistory> {
  const after = since === null ? null : inOneForm(since);
  // A folder deleted after the last build has unread messages in files of any age.
  const sinceMs = after === null || deletedFolders ? -Infinity : Date.parse(after);
  // A later line in one file would move `since` past a line typed in a file read before it.
  const want = { since: after, began: new Date().toISOString(), deletedFolders };
  const marksFor = marksOf(marks, after);
  const files = claudeSessionFiles().filter((file) => file.mtime > sinceMs);
  const placeFor = placesOnce();
  const folders = new Set<string>();
  const refused = new Map<string, LeftOutReason>();
  const found = new Map<string, Message>();
  const unreadFiles: string[] = [];
  for (const [index, file] of files.entries()) {
    let start: string | undefined;
    try {
      for await (const line of jsonlLines(file.path)) {
        // A session that starts in a project that said no can move to a folder with no store.
        start ??= folderOf(line);
        const typed = typedLine(line);
        if (typed === null) continue;
        const choice = wanted(typed, start ?? typed.cwd, placeFor, want);
        if (choice === null) continue;
        if ('leftOut' in choice) {
          refused.set(choice.cwd, choice.leftOut);
          continue;
        }
        if (deletedFolders) {
          folders.add(choice.folder);
          if (typed.at <= (folderMark(marksFor(choice.project), choice.folder) ?? '')) continue;
        }
        const text = ownWords(typed.text);
        if (!text) continue;
        const session = typed.session ?? path.basename(file.path, '.jsonl');
        // A resumed session copies its lines, with their times.
        found.set(`${typed.at}\n${text}`, { at: typed.at, session, project: choice.project, text });
      }
    } catch (error) {
      if (!isFileSystemError(error)) throw error;
      log.debug('rules: a session file cannot be read', errorClassFields(error));
      unreadFiles.push(file.path);
    }
    onProgress?.(index + 1, files.length);
  }
  const messages = [...found.values()].sort((a, b) => a.at.localeCompare(b.at));
  return { messages, unreadFiles, leftOut: tally(refused.values()), folders: [...folders] };
}
