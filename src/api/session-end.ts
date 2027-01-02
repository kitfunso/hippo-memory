import { COMPACT_RESUME_MAX_AGE_MS } from '../base/session/session-snapshot.js';
import * as path from 'node:path';
import type { HandoffEvidence } from '../base/session/handoff.js';
import type { SaveClose } from '../base/session/capture-contract.js';
import type { ProjectRef } from '../base/scope/project-identity.js';
import type { SessionEvent } from '../base/ports/store/sessions.js';
import type { TranscriptCalls } from '../base/session/transcript-calls.js';
import { truncateCodePointSafe } from '../base/util/limits.js';
import { errorMessage, log, errorFields, type LineLog, type LogFields } from '../base/util/log.js';
import { COMPACT_RESUME_EVENT_CONTENT_CAP, compactResumeText } from './context/context-render.js';
import { autoSleepDue } from './sleep/auto-sleep.js';
import { newRowsOn } from './callers.js';
import {
  snapshotFields,
  withoutDeletedPeople,
  type WorkingState,
} from '../base/session/working-state.js';
import type { Context, ContextWith } from './types.js';
import type { Ledger } from '../base/ports/store.js';
import type { DeliveryRuntime } from '../base/session/delivery.js';
import {
  bookSessionEvidence,
  type SessionEvidence,
  type SessionTranscript,
} from './session-links.js';

/** What closing one ended session needs from the host; the two readers run only when the handoff
 * is written. */
export interface SessionClose {
  sessionId: string | null;
  /**
   * A reply's end, not the session's: the handoff is updated in place and the snapshot stays for
   * the next compaction.
   */
  turn: boolean;
  /** False for a folder with no store of its own, which gets no handoff. */
  ownStore: boolean;
  /** The transcript's working state, or null with no readable transcript. */
  workingState: () => WorkingState | null;
  /** When the chat began, where its transcript says so. */
  chatStartedAt?: string;
  evidence: () => HandoffEvidence;
  /** One line to the session-end log. */
  log: LineLog;
}

/** Writes the session's handoff, then closes its snapshot unless `turn`; each step logs its own
 * failure and never throws. The handoff goes first, while the snapshot writeSessionEndHandoff
 * reads is still active. */
export async function closeEndedSession(
  ctx: ContextWith<'sessions', 'rejections' | 'folderFiles'>,
  close: SessionClose,
): Promise<void> {
  // No command run in a folder with no store can read a handoff, and the home folder would.
  if (!close.ownStore) close.log('skip handoff: this folder has no store of its own');
  else if (close.sessionId) await writeEndHandoff(ctx, close.sessionId, close);
  await writeChatFiles(ctx, close.turn ? null : close.sessionId, close.log);
  if (close.turn) {
    close.log('skip snapshot close: turn mode');
    return;
  }
  await closeSnapshot(ctx, close.sessionId, close.log);
}

/** The files of the chat that ended, and of each quiet one; see `FolderFiles.endChat`. */
async function writeChatFiles(
  ctx: ContextWith<never, 'folderFiles'>,
  ended: string | null,
  logLine: LineLog,
): Promise<void> {
  try {
    await ctx.store.folderFiles?.endChat?.(ended);
  } catch (err) {
    logLine(`note files not written: ${errorMessage(err)}`, { fields: errorFields(err) });
    log.warn('session-end: note files not written', errorFields(err));
  }
}

async function writeEndHandoff(
  ctx: ContextWith<'sessions', 'rejections'>,
  sessionId: string,
  close: SessionClose,
): Promise<void> {
  const { sessions } = ctx.store;
  try {
    const ownSnapshot =
      (await sessions.loadSnapshot(ctx.tenantId, {}, null))?.sessionId === sessionId;
    // A never-compacted session has no snapshot; read even when it has one, as another session's
    // PreCompact can take the slot before the write.
    // A handoff quotes one person's messages and has no owner, so a shared store takes none.
    const state = ctx.config.sharedStore
      ? null
      : await withoutDeletedPeople(
          ctx.store,
          ctx.tenantId,
          close.workingState(),
          close.chatStartedAt,
        );
    const derived = state === null ? null : snapshotFields(state);
    if (!ownSnapshot && !derived) {
      close.log('skip: no snapshot or transcript for session');
      return;
    }
    const sessionEnd = { sessionId, evidence: close.evidence(), derived, inPlace: close.turn };
    const handoff = await sessions.save(ctx.tenantId, 'handoff', { sessionEnd }, null);
    close.log(
      handoff
        ? `wrote handoff for session ${sessionId}`
        : `skip: kept the existing handoff for session ${sessionId}`,
    );
  } catch (err) {
    close.log(`handoff write failed: ${errorMessage(err)}`, { fields: errorFields(err) });
    log.error('session-end: handoff write failed', errorFields(err));
  }
}

// If session-end never fires (crash, kill -9), the freshness bound of an ambient snapshot load is
// the backstop.
export async function closeSnapshot(
  ctx: ContextWith<'sessions'>,
  sessionId: string | null,
  logLine: LineLog,
): Promise<void> {
  try {
    if (sessionId) {
      const close = { status: 'session-ended', sessionId };
      const closed = await ctx.store.sessions.clear(ctx.tenantId, 'snapshot', close, null);
      logLine(`closed ${closed} active snapshot(s) for session ${sessionId}`);
    } else {
      logLine('skip: no session_id in SessionEnd payload, active snapshot left untouched');
    }
  } catch (err) {
    logLine(`snapshot close failed: ${errorMessage(err)}`, { fields: errorFields(err) });
    log.error('session-end: snapshot close failed', errorFields(err));
  }
}

/** The caller's store and the global one, each once; a store that keeps no ledger is left out. */
function rereadLedgers(ctx: Context): Ledger[] {
  const local = ctx.reach?.hasLocal === false ? undefined : ctx.reach?.ledger?.ledger;
  // A call on the global store reaches it twice, as itself and as the global store beside it.
  const global = ctx.reach?.isGlobal === true ? undefined : ctx.reach?.global?.store.ledger;
  return [local, global].filter((ledger) => ledger !== undefined);
}

/** Books the ending session's re-reads in each hippo.db its ledger rows can land in (the
 * caller's and global); returns the log lines. */
export async function bookSessionRereads(
  ctx: Context,
  transcriptPath: string | undefined,
  sessionId: string | null,
): Promise<string[]> {
  if (!transcriptPath || !sessionId) return [];
  const { transcriptCalls } = ctx.infra;
  if (transcriptCalls === undefined) {
    return ['skip re-read count: this context reads no transcripts'];
  }
  let read: TranscriptCalls;
  try {
    read = await transcriptCalls(transcriptPath);
  } catch (err) {
    log.warn('session-end: transcript not read, so its re-reads go uncounted', errorFields(err));
    return [`skip re-read count: cannot read the transcript: ${errorMessage(err)}`];
  }
  const lines: string[] = [];
  let tokens = 0;
  for (const ledger of rereadLedgers(ctx)) {
    try {
      tokens += await ledger.replaceRereads(ctx.tenantId, sessionId, read.calls);
    } catch (err) {
      log.debug('session-end: re-read count failed', errorFields(err));
      lines.push(`re-read count failed: ${errorMessage(err)}`);
    }
  }
  const skipped =
    read.malformed > 0 ? `, ${read.malformed} unparsable transcript lines skipped` : '';
  lines.push(
    `re-read ${tokens} tokens over ${read.calls.length} model calls for session ${sessionId}${skipped}`,
  );
  return lines;
}

/** The block a compaction lost: the fresh task snapshot and its session trail, or null with none
 * or another session's snapshot. */
export async function compactResumeBlock(
  ctx: ContextWith<'sessions'>,
  payloadSessionId: string | null,
): Promise<string | null> {
  const { sessions } = ctx.store;
  const ambient = { maxAgeMs: COMPACT_RESUME_MAX_AGE_MS };
  // Concurrent sessions must not cross-restore; a manual run with no payload id takes the active
  // one.
  const own = payloadSessionId ? { sessionId: payloadSessionId } : {};
  const snapshot = await sessions.loadSnapshot(ctx.tenantId, { ambient, ...own }, null);
  if (!snapshot) return null;
  // A bad trail row costs the trail, not the snapshot; stderr stays out of the model's context.
  let events: SessionEvent[] = [];
  try {
    if (snapshot.sessionId) {
      events = (await sessions.read(ctx.tenantId, 'event', { sessionId: snapshot.sessionId })).map(
        (e) => ({
          ...e,
          content: truncateCodePointSafe(e.content, COMPACT_RESUME_EVENT_CONTENT_CAP),
        }),
      );
    }
  } catch (err) {
    log.warn(`hippo compact-resume: trail skipped: ${errorMessage(err)}`, errorFields(err));
  }
  return compactResumeText(snapshot, events);
}

/** Log lines held until sleep has restarted the log file. Each line is written once, so the host
 * may also flush on process exit, in case a step ends the process before the run flushes. */
export interface HeldLog {
  hold(lines: readonly string[]): void;
  flush(): void;
}

export function heldLog(write: (line: string) => void): HeldLog {
  const lines: string[] = [];
  return {
    hold(more) {
      lines.push(...more);
    },
    flush() {
      for (const line of lines.splice(0)) write(line);
    },
  };
}

/** One chat as its file was read for this close. */
export interface ReadChat<Turn> {
  readonly sessionId: string;
  readonly transcriptPath: string;
  readonly turns: readonly Turn[];
  readonly close: SaveClose;
}

export interface TurnsToSave<Turn> {
  readonly turns: readonly Turn[];
  /** False for a slice that starts after a typed turn, which holds only replies to the agent. */
  readonly fromStart: boolean;
}

export interface SessionEndWork<Turn, Scan extends { readonly turns: readonly Turn[] }> {
  mode: SaveClose;
  /** A host that closes each reply and never the session sleeps only at the auto-sleep threshold. */
  ifDue?: boolean;
  sessionId: string | null;
  transcriptPath: string | undefined;
  log: (line: string, opts?: { startFresh?: boolean; fields?: LogFields }) => void;
  held: HeldLog;
  sleep: () => Promise<boolean | void>;
  importAgentNotes: () => Promise<void>;
  readScan: (log: LineLog) => Scan | null;
  cursor: {
    /** The turns this close reads; `readAll` takes them all, whatever an earlier save read. */
    toSave: (chat: ReadChat<Turn>, readAll: boolean) => TurnsToSave<Turn>;
    save: (chat: ReadChat<Turn>) => void;
  };
  currentProject: () => ProjectRef;
  capture: (
    into: Context,
    turns: readonly Turn[] | undefined,
    originProject: ProjectRef | undefined,
    fromStart: boolean,
  ) => Promise<boolean>;
  digest: (scan: Scan | null, key: string, log: LineLog) => Promise<void>;
  /** The home store for a chat in which the person asked for privacy, once `into` holds none of it;
   * null when there is no private place, and undefined for any other chat. */
  privateStore: (
    scan: Scan | null,
    log: LineLog,
  ) => Promise<ContextWith<'sessions'> | null | undefined>;
  workingState: (log: LineLog) => ReturnType<SessionClose['workingState']>;
  evidence: () => HandoffEvidence;
  runtime: DeliveryRuntime;
  sessionEvidence?: (transcript: SessionTranscript) => Promise<SessionEvidence>;
}

/** A store that is not hippo.db is its own; hippo.db's reach says whether the folder has one. */
function hasOwnStore(ctx: Context): boolean {
  return ctx.reach?.hasLocal ?? true;
}

/** The store a session's end captures into and closes its snapshot in: the folder's own, else the
 * global one; null when neither exists. */
function endStore(ctx: ContextWith<'sessions'>): ContextWith<'sessions'> | null {
  if (hasOwnStore(ctx)) return ctx;
  const global = ctx.reach?.global;
  if (global === undefined) return null;
  return {
    tenantId: ctx.tenantId,
    actor: ctx.actor,
    store: global.store,
    config: global.config,
    infra: ctx.infra,
    detached: ctx.detached,
  };
}

/** Sleeps the folder's own store: a reply's close only at the auto-sleep threshold, a session's
 * end always. */
async function sleepStep<Turn, Scan extends { readonly turns: readonly Turn[] }>(
  ctx: ContextWith<'sessions' | 'reports'>,
  w: SessionEndWork<Turn, Scan>,
): Promise<void> {
  // Sleeping the global store from here would learn this folder's git commits into it; it has its
  // own daily sleep.
  if (!hasOwnStore(ctx)) {
    w.log('skip sleep: this folder has no store of its own', { startFresh: true });
    await w.importAgentNotes();
    return;
  }
  if (!w.ifDue && (w.mode !== 'turn' || !w.sessionId)) {
    await w.sleep();
    return;
  }
  // Each line starts the log afresh, as a sleep does.
  const prefix = w.sessionId ? `turn close, session ${w.sessionId}` : 'reply close';
  try {
    const { enabled, count, threshold, due } = await autoSleepDue(
      newRowsOn(ctx.store),
      ctx.tenantId,
      ctx.config.autoSleep,
      ctx.infra.clock(),
    );
    if (!due) {
      const why = enabled ? `${count} new memories, threshold ${threshold}` : 'auto-sleep is off';
      w.log(`${prefix}: skip sleep, ${why}`, { startFresh: true });
      return;
    }
    const refused = await w.sleep();
    w.log(
      refused
        ? `${prefix}: skip sleep, a sleep is already running`
        : `${prefix}: ran sleep at ${count} new memories (threshold ${threshold})`,
    );
  } catch (err) {
    w.log(`${prefix}: sleep check failed: ${errorMessage(err)}`, {
      startFresh: true,
      fields: errorFields(err),
    });
  }
}

/** Where a chat is saved. */
interface ChatStore {
  readonly into: ContextWith<'sessions'>;
  /** Whether that is the folder's own store, which holds typed messages, a digest and a handoff. */
  readonly own: boolean;
}

/** Null for a private chat with no private place, of which nothing is saved. */
async function chatStore<Turn, Scan extends { readonly turns: readonly Turn[] }>(
  usual: ChatStore,
  scan: Scan | null,
  w: SessionEndWork<Turn, Scan>,
): Promise<ChatStore | null> {
  const home = await w.privateStore(scan, (line, opts) => w.log(line, opts));
  if (home === undefined) return usual;
  return home === null ? null : { into: home, own: false };
}

/** Captures the session into `into`: the turns after the session's cursor, which then moves, so what
 * the person typed is extracted once. False when a reply's close failed, so the next close reads the
 * same turns again. */
async function captureStep<Turn, Scan extends { readonly turns: readonly Turn[] }>(
  { into, own }: ChatStore,
  scan: Scan | null,
  w: SessionEndWork<Turn, Scan>,
): Promise<boolean> {
  const capture = async (
    turns: readonly Turn[] | undefined,
    fromStart = true,
  ): Promise<boolean> => {
    // With no transcript of its own, capture would read this as a manual run and scan every
    // project.
    if (!w.transcriptPath) {
      w.log('skip capture: no transcript for this session');
      return false;
    }
    // In the global store, rows would otherwise read as user-global and show up in every project.
    return w.capture(into, turns, own ? undefined : w.currentProject(), fromStart);
  };
  if (!w.transcriptPath || !w.sessionId || !scan) {
    if (w.mode === 'full') await capture(scan?.turns);
    else w.log('skip capture: no readable transcript for this session');
    return true;
  }
  if (scan.turns.length === 0 && w.mode !== 'full') {
    w.log('skip capture: no turn hippo can read in this transcript');
    return true;
  }
  const { sessionId, transcriptPath, mode: close } = w;
  const chat = { sessionId, transcriptPath, turns: scan.turns, close };
  // The follow-up model judges a whole chat, so an end that asks it reads every turn again.
  const readAll = close === 'full' && into.config.capture.followUpRules === 'model';
  const { turns, fromStart } = w.cursor.toSave(chat, readAll);
  if (turns.length === 0 && close !== 'full') {
    w.log('skip capture: no new turns since the last reply');
    return true;
  }
  if (!(await capture(turns, fromStart))) return close === 'full';
  w.cursor.save(chat);
  return true;
}

/** A reply's end while the chat goes on: what the person typed, and a line only for a failure. */
async function replySave<Turn, Scan extends { readonly turns: readonly Turn[] }>(
  ctx: ContextWith<'sessions'>,
  w: SessionEndWork<Turn, Scan>,
): Promise<void> {
  const into = endStore(ctx);
  if (into === null || !into.config.capture.userMessages) return;
  const scan = w.readScan((line, opts) => {
    if (opts?.fields !== undefined) w.log(line, opts);
  });
  const store = await chatStore({ into, own: hasOwnStore(ctx) }, scan, w);
  // A shared store takes one person's chat at its end only, by the rules of that save.
  if (store === null || store.into.config.sharedStore) return;
  // A failed save wrote its line, and the next one closes the quiet chats.
  const saved = await captureStep(store, scan, { ...w, log: () => undefined });
  if (saved) await writeChatFiles(store.into, null, w.log);
}

async function bookEndEvidence<Turn, Scan extends { readonly turns: readonly Turn[] }>(
  ctx: Context,
  w: SessionEndWork<Turn, Scan>,
): Promise<string[]> {
  const { sessionId, transcriptPath, sessionEvidence, runtime } = w;
  if (w.mode !== 'full' || !sessionId || !transcriptPath) return [];
  if (sessionEvidence === undefined) {
    return ['skip session evidence: this host reads no transcript evidence'];
  }
  if (runtime !== 'claude-code') {
    return [`skip session evidence: a ${runtime} transcript is not read for evidence`];
  }
  try {
    const evidence = await sessionEvidence({ sessionId, transcriptPath });
    const { warnings, line } = await bookSessionEvidence(ctx, { sessionId, runtime }, evidence);
    return [...warnings, line];
  } catch (err) {
    log.warn(`session-end: session evidence failed: ${errorMessage(err)}`, errorFields(err));
    return [`session evidence failed: ${errorMessage(err)}`];
  }
}

export async function sessionEndWork<
  Turn,
  Scan extends { readonly turns: readonly Turn[]; readonly chatStartedAt?: string },
>(ctx: ContextWith<'sessions' | 'reports'>, w: SessionEndWork<Turn, Scan>): Promise<void> {
  if (w.mode === 'notes') return replySave(ctx, w);
  const rereadLog = await bookSessionRereads(ctx, w.transcriptPath, w.sessionId).catch((err) => {
    log.warn(`session-end: re-read count failed: ${errorMessage(err)}`, errorFields(err));
    return [`re-read count failed: ${errorMessage(err)}`];
  });
  w.held.hold([...rereadLog, ...(await bookEndEvidence(ctx, w))]);
  const into = endStore(ctx);
  try {
    if (into === null) {
      w.log('skip: no hippo store for this folder or globally', { startFresh: true });
      return;
    }
    await sleepStep(ctx, w);
  } finally {
    w.held.flush();
  }
  const scan = w.readScan((line, opts) => w.log(line, opts));
  const closeLog: LineLog = (line, opts) => w.log(line, opts);
  const store = await chatStore({ into, own: hasOwnStore(ctx) }, scan, w);
  if (store === null) return;
  if (await captureStep(store, scan, w)) {
    const session = w.sessionId || path.basename(w.transcriptPath ?? '', '.jsonl');
    // The digest goes into the folder's store, which a private chat stays out of.
    if (store.into === into) await w.digest(scan, session, closeLog);
  } else {
    // A digest holds a decision's own words, so the next close would take the decision as stored.
    w.log('skip digest: the next save reads these turns again');
  }
  await closeEndedSession(store.into, {
    sessionId: w.sessionId,
    turn: w.mode === 'turn',
    ownStore: store.own,
    workingState: () => (w.transcriptPath ? w.workingState(closeLog) : null),
    chatStartedAt: scan?.chatStartedAt,
    evidence: w.evidence,
    log: closeLog,
  });
}
