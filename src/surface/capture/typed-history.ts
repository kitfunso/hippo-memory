// The messages the user typed to Claude Code, for the rule page. A message from a project that said
// no never leaves this file.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isObjectLike, isStringValue } from '../../base/session/capture-contract.js';
import { isFileSystemError } from '../../base/util/expected-errors.js';
import { tryParseJson } from '../../base/util/json.js';
import { errorClassFields, log } from '../../base/util/log.js';
import { redactSecretsWide } from '../../base/util/secret-detect.js';
import type { Message, RulePage } from '../../domain/rule-page/page.js';
import { isSharedStore, loadConfig } from '../../host/config-file.js';
import { jsonlLines } from '../../host/jsonl-lines.js';
import { pageMayRead } from '../../host/private-chat.js';
import {
  findHippoStoreDir,
  mainCheckoutStoreDir,
  resolveProjectIdentity,
} from '../../host/project-identity.js';
import { inGlobalStore, projectId, type ProjectRef } from '../../base/scope/project-identity.js';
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
  /** The project of each message, with the ids it had before. */
  readonly projects: ReadonlySet<ProjectRef>;
  readonly unreadFiles: readonly string[];
  /** Folders with a typed message that was left out, counted by reason. */
  readonly leftOut: ReadonlyMap<LeftOutReason, number>;
}

type Place = { readonly project: ProjectRef } | { readonly leftOut: LeftOutReason };

function placeOf(cwd: string): Place {
  // A relative or empty folder would be read as the folder of this process.
  if (!path.isAbsolute(cwd)) return { leftOut: 'folder is gone' };
  try {
    const project = inGlobalStore(resolveProjectIdentity(cwd));
    for (const store of [findHippoStoreDir(cwd), mainCheckoutStoreDir(cwd)]) {
      if (store && isSharedStore(store)) return { leftOut: 'shared store' };
      if (store && !loadConfig(store).capture.userMessages) return { leftOut: 'saving is off' };
    }
    // A deleted folder that lies in no project cannot say that its owner allows reading.
    if (projectId(project) === '' && !fs.existsSync(cwd)) return { leftOut: 'folder is gone' };
    return { project };
  } catch (error) {
    // Settings or a link that hippo cannot read count as off.
    log.warn('rules: one folder is left out, its settings cannot be read', errorClassFields(error));
    return { leftOut: 'settings hippo cannot read' };
  }
}

type Choice =
  | { readonly project: ProjectRef }
  | { readonly cwd: string; readonly leftOut: LeftOutReason };

/** What one message gets from the folder its session started in and the folder of its line. */
function choose(start: string, cwd: string, placeFor: (folder: string) => Place): Choice {
  const first = placeFor(start);
  if ('leftOut' in first) return { cwd: start, leftOut: first.leftOut };
  const place = placeFor(cwd);
  return 'leftOut' in place ? { cwd, leftOut: place.leftOut } : place;
}

interface ScanOptions {
  /** A message up to the mark of its project's page is read and left out. */
  readonly marks?: (project: ProjectRef) => Pick<RulePage, 'readTo'> | undefined;
  readonly onProgress?: (done: number, of: number) => void;
  /** Read these files and no other, whatever their times; the caller keeps track of what it read. */
  readonly files?: readonly string[];
}

interface Wanted {
  readonly since: string | null;
  /** null: no upper limit. */
  readonly began: string | null;
}

/** The choice for a line that this scan wants, else null. */
function wanted(
  typed: TypedLine,
  start: string,
  placeFor: (folder: string) => Place,
  { since, began }: Wanted,
): Choice | null {
  if ((began !== null && typed.at > began) || (since !== null && typed.at <= since)) return null;
  return choose(start, typed.cwd, placeFor);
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

const changedSince = (sinceMs: number): string[] =>
  claudeSessionFiles().flatMap((file) => (file.mtime > sinceMs ? file.path : []));

/** Every message typed after `since` and before this scan began; `onProgress` is told after each
 * session file. */
export async function typedHistory(
  since: string | null,
  { marks, onProgress, files: listed }: ScanOptions = {},
): Promise<TypedHistory> {
  const after = since === null ? null : inOneForm(since);
  const sinceMs = after === null ? -Infinity : Date.parse(after);
  // A later line in one file would move `since` past a line typed in a file read before it.
  const want = { since: after, began: listed ? null : new Date().toISOString() };
  const files = listed ?? changedSince(sinceMs);
  const placeFor = placesOnce();
  const refused = new Map<string, LeftOutReason>();
  const found = new Map<string, Message>();
  const projects = new Set<ProjectRef>();
  const unreadFiles: string[] = [];
  for (const [index, file] of files.entries()) {
    if (!pageMayRead(path.basename(file, '.jsonl'))) continue;
    let start: string | undefined;
    try {
      for await (const line of jsonlLines(file)) {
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
        const mark = marks?.(choice.project)?.readTo;
        // By the clock: one moment has more than one text form.
        if (mark && Date.parse(typed.at) <= Date.parse(mark)) continue;
        const text = ownWords(typed.text);
        if (!text) continue;
        const session = typed.session ?? path.basename(file, '.jsonl');
        // A resumed session copies its lines, with their times.
        const project = projectId(choice.project) || null;
        found.set(`${typed.at}\n${text}`, { at: typed.at, session, project, text });
        projects.add(choice.project);
      }
    } catch (error) {
      if (!isFileSystemError(error)) throw error;
      log.debug('rules: a session file cannot be read', errorClassFields(error));
      unreadFiles.push(file);
    }
    onProgress?.(index + 1, files.length);
  }
  const messages = [...found.values()].sort((a, b) => a.at.localeCompare(b.at));
  return { messages, projects, unreadFiles, leftOut: tally(refused.values()) };
}
