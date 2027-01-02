// Guards and their log, kept as files under `<root>/guards`.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { guardCounts, type GuardEvent, type GuardRecord } from '../../base/guards/guard-log.js';
import { isJsonObject, isJsonString, knownOption, tryParseJson } from '../../base/util/json.js';
import { errorCode, errorFields, log } from '../../base/util/log.js';
import { blockHash } from '../../base/util/token-text.js';
import { splitFrontmatter } from '../../domain/agent-memories/files.js';
import { removeFile, writeFileAtomic } from '../../host/atomic-write.js';
import { PRIVATE_DIR } from '../../host/private-dir.js';
import { realpathOfNearest } from '../../host/real-path.js';

const FOLDER = 'guards';
const LOG_FILE = 'log.jsonl';
const HEADER = '// hippo-guard ';

export type GuardEntry =
  | { readonly id: string; readonly state: 'damaged'; readonly file: string }
  | {
      readonly id: string;
      readonly state: 'live' | 'changed' | 'off' | 'gone';
      readonly record: GuardRecord;
      readonly code: string;
    };

/** A changed note can match again and a read failure can be temporary. */
export function needsCheck(guards: readonly GuardEntry[]): boolean {
  return guards.some((g) => g.state !== 'off' && g.state !== 'gone');
}

export interface GuardFiles {
  readonly lock: string;
  enabled(): boolean;
  setEnabled(on: boolean): void;
  /** True after `hippo guard off`, until `hippo guard on`: nothing asks, and builds add no Stop entry. */
  stopped(): boolean;
  setStopped(stopped: boolean): void;
  fileOf(id: string): string;
  /**
   * Every guard file, in id order; `events` is the log when the caller has read it already. Throws
   * when the folder, or the log it has to read itself, cannot be read.
   */
  list(events?: readonly GuardEvent[]): GuardEntry[];
  /** Writes the guard of `note`, in place of an older one; throws when the note cannot be read or the write fails. */
  save(note: string, code: string): void;
  /** Deletes the guard of `note`; false when it has none. */
  remove(note: string): boolean;
  /** The log, oldest first, without its damaged lines. */
  events(): GuardEvent[];
  /** Adds one line to the log; throws when the write fails. */
  append(event: GuardEvent): void;
}

const foldCase = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

/** `folder` in the form two note folders are compared in: its real path, lower case on Windows. */
export const guardFolderKey = (folder: string): string => foldCase(realpathOfNearest(folder));

/** The id of the guard of the note at `note`; it resolves after the note is deleted. */
export function guardId(note: string): string {
  return blockHash(path.join(guardFolderKey(path.dirname(note)), foldCase(path.basename(note))));
}

/** The hash of a note's text below its frontmatter, so an edit of the frontmatter keeps it. */
export const noteHash = (text: string): string => blockHash(splitFrontmatter(text).body);

function readIfThere(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (['ENOENT', 'ENOTDIR'].includes(errorCode(err))) return null;
    throw err;
  }
}

function parseGuard(text: string): { record: GuardRecord; code: string } | null {
  const end = text.indexOf('\n');
  if (end < 0 || !text.startsWith(HEADER)) return null;
  const header = tryParseJson(text.slice(HEADER.length, end));
  if (!isJsonObject(header)) return null;
  const { note, hash, created } = header;
  if (!isJsonString(note) || !isJsonString(hash) || !isJsonString(created)) return null;
  return { record: { note, hash, created }, code: text.slice(end + 1) };
}

function parseEvent(line: string): GuardEvent | null {
  const value = tryParseJson(line);
  if (!isJsonObject(value)) return null;
  const { at, guard, session, turn, hash } = value;
  if (!isJsonString(at) || !isJsonString(guard)) return null;
  if (!isJsonString(session) || !isJsonString(turn)) return null;
  const base = { at, guard, session, turn };
  if (value.kind === 'request') {
    return isJsonString(hash) ? { ...base, kind: 'request', hash } : null;
  }
  const kinds = ['asked', 'wrong', 'kept', 'unread', 'failed', 'told', 'off'] as const;
  const kind = knownOption(kinds, value.kind);
  return kind ? { ...base, kind } : null;
}

// SHORTCUT: the whole log is read at each stop; read only its tail once that shows in hook time.
function readEvents(file: string): GuardEvent[] {
  const lines = (readIfThere(file) ?? '').split('\n').filter((line) => line !== '');
  const events = lines.map(parseEvent).filter((e) => e !== null);
  const damaged = lines.length - events.length;
  if (damaged > 0) log.warn(`${file}: skipped ${damaged} damaged line(s)`);
  return events;
}

function entryOf(id: string, file: string, events: readonly GuardEvent[]): GuardEntry {
  try {
    const guard = parseGuard(fs.readFileSync(file, 'utf8'));
    if (!guard) return { id, state: 'damaged', file };
    const note = readIfThere(guard.record.note);
    if (note === null) return { id, state: 'gone', ...guard };
    if (noteHash(note) !== guard.record.hash) return { id, state: 'changed', ...guard };
    const off = guardCounts(events, id, guard.record.created).wrong > 0;
    return { id, state: off ? 'off' : 'live', ...guard };
  } catch (err) {
    // One unreadable guard or note must not stop the others.
    log.warn(`guard ${id} could not be read`, errorFields(err));
    return { id, state: 'damaged', file };
  }
}

/** The guards under `root`, which the caller picks: the global hippo folder. */
export function guardFiles(root: string): GuardFiles {
  const dir = path.join(root, FOLDER);
  const logFile = path.join(dir, LOG_FILE);
  const mark = path.join(dir, 'on');
  const off = path.join(dir, 'off');
  const setMark = (file: string, there: boolean): void => {
    if (!there) return removeFile(file);
    fs.mkdirSync(dir, PRIVATE_DIR);
    writeFileAtomic(file, '');
  };
  const fileOf = (id: string): string => path.join(dir, `${id}.js`);
  return {
    lock: path.join(dir, 'hook.lock'),
    enabled: () => fs.existsSync(mark),
    setEnabled: (on) => setMark(mark, on),
    stopped: () => fs.existsSync(off),
    setStopped: (stopped) => setMark(off, stopped),
    fileOf,
    list(known) {
      if (!fs.existsSync(dir)) return [];
      const events = known ?? readEvents(logFile);
      const names = fs.readdirSync(dir).filter((name) => name.endsWith('.js'));
      const ids = names.map((name) => name.slice(0, -'.js'.length)).sort();
      return ids.map((id) => entryOf(id, fileOf(id), events));
    },
    save(note, code) {
      const record: GuardRecord = {
        note: path.resolve(note),
        hash: noteHash(fs.readFileSync(note, 'utf8')),
        created: new Date().toISOString(),
      };
      fs.mkdirSync(dir, PRIVATE_DIR);
      writeFileAtomic(fileOf(guardId(note)), `${HEADER}${JSON.stringify(record)}\n${code}`);
    },
    remove(note) {
      const file = fileOf(guardId(note));
      const had = fs.existsSync(file);
      removeFile(file);
      return had;
    },
    events: () => readEvents(logFile),
    append(event) {
      fs.mkdirSync(dir, PRIVATE_DIR);
      // The newline first, so a write that broke off ends before the next line starts.
      fs.appendFileSync(logFile, `\n${JSON.stringify(event)}`);
    },
  };
}
