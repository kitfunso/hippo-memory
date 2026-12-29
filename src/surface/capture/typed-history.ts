// The messages the user typed to Claude Code, for the rule page. A message from a project that said
// no never leaves this file.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isObjectLike, isStringValue } from '../../base/session/capture-contract.js';
import { isFileSystemError } from '../../base/util/expected-errors.js';
import { tryParseJson } from '../../base/util/json.js';
import { errorClassFields, log } from '../../base/util/log.js';
import { redactSecretsWide } from '../../base/util/secret-detect.js';
import type { Message } from '../../domain/rule-page/page.js';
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
}

type Place = { readonly project: string | null } | { readonly leftOut: LeftOutReason };

function placeOf(cwd: string): Place {
  // A relative or empty folder would be read as the folder of this process.
  if (!path.isAbsolute(cwd)) return { leftOut: 'folder is gone' };
  try {
    const project = sharedId(resolveProjectIdentity(cwd)) || null;
    if (project === null && !fs.existsSync(cwd)) return { leftOut: 'folder is gone' };
    for (const store of [findHippoStoreDir(cwd), mainCheckoutStoreDir(cwd)]) {
      if (store && isSharedStore(store)) return { leftOut: 'shared store' };
      if (store && !loadConfig(store).capture.userMessages) return { leftOut: 'saving is off' };
    }
    return { project };
  } catch (error) {
    // Settings or a link that hippo cannot read count as off.
    log.warn('rules: one folder is left out, its settings cannot be read', errorClassFields(error));
    return { leftOut: 'settings hippo cannot read' };
  }
}

interface TypedLine {
  readonly at: string;
  readonly session: string | null;
  readonly cwd: string;
  readonly text: string;
}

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
    at,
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

/** Every message typed after `since` and before this scan began; `onProgress` is told after each
 * session file. */
export async function typedHistory(
  since: string | null,
  onProgress?: (done: number, of: number) => void,
): Promise<TypedHistory> {
  const sinceMs = since === null ? -Infinity : Date.parse(since);
  // A later line in one file would move `since` past a line typed in a file read before it.
  const began = new Date().toISOString();
  const files = claudeSessionFiles().filter((file) => file.mtime > sinceMs);
  const places = new Map<string, Place>();
  const placeFor = (cwd: string): Place => {
    const place = places.get(cwd) ?? placeOf(cwd);
    places.set(cwd, place);
    return place;
  };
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
        if (typed === null || typed.at > began || (since !== null && typed.at <= since)) continue;
        const cwd = start !== undefined && 'leftOut' in placeFor(start) ? start : typed.cwd;
        const place = placeFor(cwd);
        if ('leftOut' in place) {
          refused.set(cwd, place.leftOut);
          continue;
        }
        const text = ownWords(typed.text);
        if (!text) continue;
        const session = typed.session ?? path.basename(file.path, '.jsonl');
        // A resumed session copies its lines, with their times.
        found.set(`${typed.at}\n${text}`, { at: typed.at, session, project: place.project, text });
      }
    } catch (error) {
      if (!isFileSystemError(error)) throw error;
      log.debug('rules: a session file cannot be read', errorClassFields(error));
      unreadFiles.push(file.path);
    }
    onProgress?.(index + 1, files.length);
  }
  const leftOut = new Map<LeftOutReason, number>();
  for (const reason of refused.values()) leftOut.set(reason, (leftOut.get(reason) ?? 0) + 1);
  const messages = [...found.values()].sort((a, b) => a.at.localeCompare(b.at));
  return { messages, unreadFiles, leftOut };
}
