// Guards and their log, kept as files under `<root>/guards`.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isOff, type GuardEvent, type GuardRecord } from '../../base/guards/guard-log.js';
import { isJsonObject, isJsonString, knownOption, tryParseJson } from '../../base/util/json.js';
import { errorCode, errorFields, log } from '../../base/util/log.js';
import { blockHash } from '../../base/util/token-text.js';
import { splitFrontmatter } from '../../domain/agent-memories/files.js';
import { writeFileAtomic } from '../../host/atomic-write.js';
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

export interface GuardFiles {
  /** Every guard file, in id order; throws when the log or the folder cannot be read. */
  list(): GuardEntry[];
  /** Writes the guard of `note`, in place of an older one; throws when the note cannot be read or the write fails. */
  save(note: string, code: string): void;
  /** Deletes the guard of `note`; false when it has none. */
  remove(note: string): boolean;
  /** The log, oldest first, without its damaged lines. */
  events(): GuardEvent[];
  /** Adds one line to the log; throws when the write fails. */
  append(event: GuardEvent): void;
}

// The folder's real path, so the id still resolves after the note is deleted.
function guardId(note: string): string {
  const key = path.join(realpathOfNearest(path.dirname(note)), path.basename(note));
  return blockHash(process.platform === 'win32' ? key.toLowerCase() : key);
}

const noteHash = (text: string): string => blockHash(splitFrontmatter(text).body);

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
  const kind = knownOption(['asked', 'wrong', 'kept'] as const, value.kind);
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
    const off = isOff(events, id, guard.record.created);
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
  const fileOf = (id: string): string => path.join(dir, `${id}.js`);
  return {
    list() {
      if (!fs.existsSync(dir)) return [];
      const events = readEvents(logFile);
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
      fs.rmSync(file, { force: true });
      return had;
    },
    events: () => readEvents(logFile),
    append(event) {
      fs.mkdirSync(dir, PRIVATE_DIR);
      fs.appendFileSync(logFile, `${JSON.stringify(event)}\n`);
    },
  };
}
