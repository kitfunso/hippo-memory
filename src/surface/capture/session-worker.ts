// One session-end worker per session at a time, plus how far turn capture has read that session's
// transcript. Two fast replies would otherwise start two workers that both read the dedupe keys
// before either writes.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { homeDir } from '../../host/agent-homes.js';
import { takeFileLock, type StatFn } from '../../host/file-lock.js';
import {
  errorCode,
  errorMessage,
  log as logger,
  errorFields,
  type LineLog,
} from '../../base/util/log.js';
import {
  isObjectLike,
  isStringValue,
  type ProgressCursor,
  type SaveClose,
} from '../../base/session/capture-contract.js';
import type { TurnsToSave } from '../../api/session-end.js';
import { SESSION_ID_RE } from '../../base/util/session-id.js';
import type { SessionTurn } from './transcript.js';
import { blockHash } from '../../base/util/token-text.js';
import { HIPPO_DIR } from '../../base/util/agent-homes.js';
import { DAY_MS } from '../../base/util/time.js';
import { PRIVATE_DIR } from '../../host/private-dir.js';
import { realpathOrResolve } from '../../host/real-path.js';
import { nameWithSuffix } from '../../host/temp-name.js';
import { removeFile, writeFileAtomic } from '../../host/atomic-write.js';

/** A turn or notes close runs after each reply; a full close runs once, when the session ends. */
export type WorkerMode = SaveClose;

interface SessionStateFiles {
  readonly lock: string;
  readonly queued: string;
  readonly cursor: string;
  readonly turns: string;
}

const TURNS = '.turns.jsonl';
const sessionsDir = (): string => path.join(homeDir(), HIPPO_DIR, 'sessions');

/** Null for a missing id or one that could climb out of the sessions folder. */
function sessionStateFiles(sessionId: string | null): SessionStateFiles | null {
  if (sessionId === null || !SESSION_ID_RE.test(sessionId)) return null;
  const base = path.join(sessionsDir(), sessionId);
  return {
    lock: `${base}.lock.db`,
    queued: `${base}.queued`,
    cursor: `${base}.cursor.json`,
    turns: `${base}${TURNS}`,
  };
}

/** The file hippo keeps a chat's messages in when the host has no transcript it documents. */
export function turnFile(sessionId: string): string | null {
  return sessionStateFiles(sessionId)?.turns ?? null;
}

// The lock is best-effort, so the work still runs; the line says why it ran without one.
function warnUnusableLockOnce<E>(lock: string, cause: E): void {
  const code = errorCode(cause) || 'no errno';
  // Keyed by error class, not lock path: a key per session would crowd the capped once-only key set.
  logger.warnThenDebug(
    `session-worker-lock:${code}`,
    `session worker: lock ${lock} cannot be taken (${code}: ${errorMessage(cause)}), so the work runs without it`,
    errorFields(cause),
  );
}

/** False when the request could not be queued; the caller then refuses the run, since an
 * unlocked worker could race a live one. */
function queueRun(files: SessionStateFiles, mode: WorkerMode): boolean {
  try {
    fs.mkdirSync(path.dirname(files.queued), PRIVATE_DIR);
  } catch (err) {
    logger.warn(
      `session worker: cannot create ${path.dirname(files.queued)}, ` +
        `so the ${mode} close is not run: ${errorMessage(err)}`,
      errorFields(err),
    );
    return false;
  }
  try {
    publishRequest(files.queued, mode);
    return true;
  } catch (err) {
    logger.warn(
      `session worker: cannot queue the ${mode} close in ${files.queued}, so it is not run: ${errorMessage(err)}`,
      errorFields(err),
    );
    return false;
  }
}

/** Writes the request whole, then links it into place, so a taker never reads half a word and a
 * waiting request is replaced only by a stronger one. */
function publishRequest(queued: string, mode: WorkerMode): void {
  const written = nameWithSuffix(queued, `.${process.pid}.new`);
  fs.writeFileSync(written, mode);
  try {
    fs.linkSync(written, queued);
  } catch (err) {
    // A request waits, or this file system has no hard links.
    const waiting = queuedMode(queued);
    logger.debug(`session worker: ${queued} not linked: ${errorMessage(err)}`, errorFields(err));
    if (strongestMode(`${waiting}${mode}`) !== waiting) {
      // Never in place: a taker could read the file while it is empty.
      writeFileAtomic(queued, mode, { durable: false, inPlace: false });
    }
  } finally {
    removeFile(written);
  }
}

/** The strongest close a queue file asks for; null for one that holds no word. */
function strongestMode(text: string): WorkerMode | null {
  return (['full', 'turn', 'notes'] as const).find((mode) => text.includes(mode)) ?? null;
}

type TakeFailed = { readonly kind: 'failed'; readonly err: unknown };
type Take =
  | { readonly kind: 'took'; readonly mode: WorkerMode }
  | { readonly kind: 'empty' }
  | TakeFailed;

/** Takes the queued request by renaming it, so one queued while this reads it lands in a fresh
 * file. */
function takeQueued(queued: string, own: WorkerMode): Take {
  const taken = nameWithSuffix(queued, `.${process.pid}`);
  try {
    fs.renameSync(queued, taken);
  } catch (err) {
    // ENOENT means nothing is queued; any other refusal leaves the request queued for the next
    // round, but is told.
    if (errorCode(err) === 'ENOENT') return { kind: 'empty' };
    logger.warn(
      `session worker: cannot take the queued request ${queued}: ${errorMessage(err)}`,
      errorFields(err),
    );
    return { kind: 'failed', err };
  }
  try {
    // A request is published whole, so a file with no word is damaged and is never read as an end.
    const unwritten = own === 'full' ? 'notes' : own;
    return { kind: 'took', mode: strongestMode(fs.readFileSync(taken, 'utf8')) ?? unwritten };
  } finally {
    removeFile(taken);
  }
}

// Rounds in which takeQueued took nothing: such a request stays queued for the next worker instead of spinning here.
const MAX_ROUNDS = 5;

function queuedMode(queued: string): WorkerMode | null {
  try {
    return strongestMode(fs.readFileSync(queued, 'utf8'));
  } catch (err) {
    logger.debug(`session worker: cannot read ${queued}: ${errorMessage(err)}`, errorFields(err));
    return null;
  }
}

function reportGaveUp(queued: string, lastFailed: TakeFailed | null, gaveUp?: LineLog): void {
  const lastTake =
    lastFailed === null
      ? 'none: the request was queued again each round'
      : errorMessage(lastFailed.err);
  const line =
    `session worker: gave up after ${MAX_ROUNDS} rounds with the ${queuedMode(queued) ?? 'unreadable'} request ` +
    `still queued in ${queued}; ` +
    `last take error: ${lastTake}`;
  logger.warn(line, lastFailed === null ? undefined : errorFields(lastFailed.err));
  gaveUp?.(line);
}

/** Runs `work` unless a live worker holds this session, which then runs the request after its
 * own so the last reply is never dropped. A detached worker's stderr goes nowhere, so `gaveUp`
 * is where it leaves the line saying it stopped with the request still queued. */
export async function runSessionWorker(
  sessionId: string | null,
  mode: WorkerMode,
  work: (mode: WorkerMode) => Promise<void>,
  gaveUp?: LineLog,
): Promise<void> {
  const files = sessionStateFiles(sessionId);
  if (files === null) return work(mode);
  if (!queueRun(files, mode)) return;
  let idleRounds = 0;
  let lastFailed: TakeFailed | null = null;
  for (let take = takeFileLock(files.lock); take.kind !== 'held'; take = takeFileLock(files.lock)) {
    if (take.kind === 'unusable') {
      warnUnusableLockOnce(files.lock, take.cause);
      return work(mode);
    }
    let ran = false;
    let next: Take = { kind: 'empty' };
    try {
      const takeNext = (): Take => takeQueued(files.queued, mode);
      for (next = takeNext(); next.kind === 'took'; next = takeNext()) {
        ran = true;
        await work(next.mode);
      }
    } finally {
      take.lock.release();
    }
    if (next.kind === 'failed') lastFailed = next;
    // A taker that found the lock held left its request queued, so look again after every release.
    if (!fs.existsSync(files.queued)) return;
    if (!ran && ++idleRounds >= MAX_ROUNDS) {
      reportGaveUp(files.queued, lastFailed, gaveUp);
      return;
    }
  }
}

function turnKey(turn: SessionTurn): string {
  // The line's own id or time tells a repeated prompt from the one read before.
  return blockHash(`${turn.role}\n${turn.lineId ?? turn.at ?? ''}\n${turn.text}`);
}

/** The cursor position after `turns`: how many there were and a hash of the last. */
export function turnPosition(turns: readonly SessionTurn[]): string {
  return turns.length === 0 ? '0:' : `${turns.length}:${turnKey(turns[turns.length - 1])}`;
}

/** The turns after `position`; all of them when it is null or its last turn is no longer in
 * view. */
export function turnsAfter(
  turns: readonly SessionTurn[],
  position: string | null,
): readonly SessionTurn[] {
  if (position === null) return turns;
  const [countText, key] = position.split(':');
  const count = Number(countText);
  if (!Number.isInteger(count) || count <= 0) return turns;
  // A tail read shifts the count, and a line can repeat with no id or time, so the first match is
  // the earliest place that can be right: a turn is then read twice, never skipped.
  const found = turns.findIndex((turn) => turnKey(turn) === key);
  return found >= 0 && found < count ? turns.slice(found + 1) : turns;
}

/** How far the saves of one chat have read it. */
export type TurnCursor = Pick<ProgressCursor, 'position' | 'typed'>;

/** `fromStart` is true while no typed turn stands before them, so the first one is the request. */
export function turnsToSave(
  turns: readonly SessionTurn[],
  cursor: TurnCursor | null,
  close: SaveClose,
): TurnsToSave<SessionTurn> {
  const after = (position: string | undefined): number =>
    position === undefined ? 0 : turns.length - turnsAfter(turns, position).length;
  const read = after(cursor?.position);
  const typed = Math.max(read, after(cursor?.typed));
  const agent = { notes: turns.length, turn: read, full: 0 }[close];
  return {
    turns: turns.filter((turn, i) => i >= (turn.role === 'user' ? typed : agent)),
    fromStart: !turns.slice(0, typed).some((turn) => turn.role === 'user'),
  };
}

/** Null when no place was saved, it names another file, or it is unreadable. */
export function loadCursor(sessionId: string, transcriptPath: string): TurnCursor | null {
  const file = sessionStateFiles(sessionId)?.cursor;
  if (!file || !fs.existsSync(file)) return null;
  try {
    const cursor: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isObjectLike(cursor) || !('source' in cursor) || !isStringValue(cursor.source)) {
      return null;
    }
    // A host can name one chat file in two spellings, such as through a linked home folder.
    if (realpathOrResolve(cursor.source) !== realpathOrResolve(transcriptPath)) return null;
    if (!('position' in cursor) || !isStringValue(cursor.position)) return null;
    const typed = 'typed' in cursor && isStringValue(cursor.typed) ? cursor.typed : undefined;
    return { position: cursor.position, typed };
  } catch (err) {
    // A torn cursor means the next capture reads every turn, which the dedupe keys absorb.
    if (err instanceof SyntaxError) return null;
    logger.warn(
      `session worker: cannot read the cursor ${file}: ${errorMessage(err)}`,
      errorFields(err),
    );
    return null;
  }
}

/** A notes save reads `position` again, since a save outside this chat's lock can have moved it. */
export function saveTurnPosition(
  sessionId: string,
  transcriptPath: string,
  turns: readonly SessionTurn[],
  logLine: LineLog,
  { runtime, close }: { readonly runtime: string; readonly close: SaveClose },
): void {
  const file = sessionStateFiles(sessionId)?.cursor;
  if (!file) return;
  const cursor: ProgressCursor = {
    runtime,
    sessionId,
    source: transcriptPath,
    ...(close === 'notes'
      ? {
          position: loadCursor(sessionId, transcriptPath)?.position ?? turnPosition([]),
          typed: turnPosition(turns.slice(0, turns.map((t) => t.role).lastIndexOf('user') + 1)),
        }
      : { position: turnPosition(turns) }),
    updatedAt: new Date().toISOString(),
  };
  try {
    fs.mkdirSync(path.dirname(file), PRIVATE_DIR);
    writeFileAtomic(file, JSON.stringify(cursor), {
      durable: false,
      inPlace: false,
      replaceReadOnly: true,
    });
  } catch (err) {
    // Windows refuses the rename (EPERM) while another process has the cursor open; the next reply
    // re-reads these turns, which the dedupe keys absorb.
    logLine(`cursor not saved: ${errorMessage(err)}`, { fields: errorFields(err) });
  }
}

// The mark of a chat that waits for a run, and its name while a run holds it.
const UNREAD = '.unread';
const TAKEN = `${UNREAD}.taken`;
const MARK = /^(.+)\.unread(?:\.taken)?$/;

export interface UnreadChat {
  readonly id: string;
  /** The chat's transcript. */
  readonly file: string;
  /** Since when it waits, by hippo's clock. */
  readonly at: string;
}

const markFile = (id: string, suffix: string): string => path.join(sessionsDir(), `${id}${suffix}`);

/** Marks a chat as unread; a mark that is there keeps its time. */
export function markUnread({ id, file, at }: UnreadChat): void {
  if (!SESSION_ID_RE.test(id)) return;
  try {
    fs.mkdirSync(sessionsDir(), PRIVATE_DIR);
    const how = { flag: 'wx', mode: 0o600 } as const;
    fs.writeFileSync(markFile(id, UNREAD), JSON.stringify({ file, at }), how);
  } catch (err) {
    if (errorCode(err) === 'EEXIST') return;
    logger.warn(`session worker: chat not marked: ${errorMessage(err)}`, errorFields(err));
  }
}

function readMark(name: string): UnreadChat[] {
  const id = MARK.exec(name)?.[1];
  if (id === undefined) return [];
  try {
    const mark: unknown = JSON.parse(fs.readFileSync(path.join(sessionsDir(), name), 'utf8'));
    if (!isObjectLike(mark) || !('file' in mark) || !('at' in mark)) return [];
    const { file, at } = mark;
    return isStringValue(file) && isStringValue(at) ? [{ id, file, at }] : [];
  } catch (err) {
    logger.debug(`session worker: mark ${name} not read`, errorFields(err));
    return [];
  }
}

/** The chats that wait, under either name. */
export function unreadChats(): UnreadChat[] {
  try {
    return fs.readdirSync(sessionsDir()).flatMap(readMark);
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') logger.debug('session worker: no marks', errorFields(err));
    return [];
  }
}

/** Takes each chat that waits by a rename, so a mark that a reply leaves meanwhile is a new one. */
export function takeUnread(): UnreadChat[] {
  const waiting = new Map(unreadChats().map((chat) => [chat.id, chat]));
  for (const id of waiting.keys()) {
    try {
      fs.renameSync(markFile(id, UNREAD), markFile(id, TAKEN));
    } catch (err) {
      // ENOENT: only the taken name is there, from a run that died.
      if (errorCode(err) !== 'ENOENT') logger.debug('session worker: not taken', errorFields(err));
    }
  }
  return [...waiting.values()];
}

/** Ends a run's hold on a chat; `again` first marks one whose messages stay unread. */
export function releaseUnread(id: string, again?: UnreadChat): void {
  if (again) markUnread(again);
  removeFile(markFile(id, TAKEN));
}

/** A temp file of a cursor or of a queued request that a killed process left. */
const LEFTOVER = /\.(?:cursor\.json\.\d+(?:\.\d+)*\.tmp|queued\.\d+\.new)$/;
const CURSOR_MAX_AGE_MS = 30 * DAY_MS;
const LOCK_DB = '.lock.db';

/** A text lock from before 3.0 names no process any more, so a day old is long dead. */
const LEGACY_LOCK_MAX_AGE_MS = DAY_MS;

/** Age limit in ms for a file in the sessions folder that a prune may remove; null for any other. */
function pruneLimit(name: string): number | null {
  const chatFile = name.endsWith('.cursor.json') || name.endsWith(TURNS) || MARK.test(name);
  if (chatFile || LEFTOVER.test(name)) {
    return CURSOR_MAX_AGE_MS;
  }
  return name.endsWith('.lock') ? LEGACY_LOCK_MAX_AGE_MS : null;
}

/** A session's lock file goes when the session is idle past the cursor age and the file is as old; a
 * session with no cursor counts as idle once its lock file is that old. */
function lockDbIdle(dir: string, id: string, file: string, nowMs: number): boolean {
  if (fs.existsSync(path.join(dir, `${id}.queued`))) return false;
  const cursor = fs.statSync(path.join(dir, `${id}.cursor.json`), { throwIfNoEntry: false });
  if (cursor !== undefined && nowMs - cursor.mtimeMs < CURSOR_MAX_AGE_MS) return false;
  const lock = fs.statSync(file, { throwIfNoEntry: false });
  return lock !== undefined && lock.isFile() && nowMs - lock.ctimeMs >= CURSOR_MAX_AGE_MS;
}

/** Removes an idle session's lock file as its holder; true when removed. A held file is skipped, and
 * remove() re-checks the age of the generation held. SHORTCUT: a request queued after the check
 * below waits for the session's next hook; upgrade: queue under a short take of this lock. */
function pruneLockDb(dir: string, name: string, nowMs: number, stat?: StatFn): boolean {
  const file = path.join(dir, name);
  if (!lockDbIdle(dir, name.slice(0, -LOCK_DB.length), file, nowMs)) return false;
  const take = takeFileLock(file, stat);
  if (take.kind === 'unusable') {
    logger.warn(
      `session worker: cannot take ${file} to prune it: ${errorMessage(take.cause)}`,
      errorFields(take.cause),
    );
    return false;
  }
  if (take.kind !== 'taken') return false;
  if (fs.existsSync(path.join(dir, `${name.slice(0, -LOCK_DB.length)}.queued`))) {
    take.lock.release();
    return false;
  }
  take.lock.remove(nowMs - CURSOR_MAX_AGE_MS);
  return !fs.existsSync(file);
}

/** Removes cursor files, turn files and leftovers of the old text locks past their age, and the lock file of a
 * session idle that long. Never throws; returns the number removed. */
export function pruneSessionFiles(nowMs: number, takeStat?: StatFn): number {
  const dir = sessionsDir();
  let removed = 0;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') {
      logger.warn(`session worker: cannot prune ${dir}: ${errorMessage(err)}`, errorFields(err));
    }
    return 0;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      if (name.endsWith(LOCK_DB)) {
        if (pruneLockDb(dir, name, nowMs, takeStat)) removed++;
        continue;
      }
      const limit = pruneLimit(name);
      if (limit === null) continue;
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (stat === undefined || !stat.isFile() || nowMs - stat.mtimeMs < limit) continue;
      removeFile(file);
      removed++;
    } catch (err) {
      logger.warn(`session worker: cannot prune ${file}: ${errorMessage(err)}`, errorFields(err));
    }
  }
  return removed;
}
