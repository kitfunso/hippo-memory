import * as os from 'node:os';
import * as path from 'node:path';
import { envCaptureScripted, envNoPlanPays, envReadOnly } from '../../../base/util/env.js';
import { DEFAULT_TENANT_ID } from '../../../base/util/tenant.js';
import { switchedOn } from '../../../domain/rule-page/book.js';
import { readRuleBook } from '../../../infra/rule-page-file.js';
import { cliGlobalRoot } from '../cli-global.js';
import {
  readSessionScan,
  recordSessionDigest,
  type SessionScan,
} from '../../capture/session-digest.js';
import { inGlobalStore, type ProjectRef } from '../../../base/scope/project-identity.js';
import { loadConfig } from '../../../host/config-file.js';
import { markUnsavedChat } from '../../../host/private-chat.js';
import { isInitialized } from '../../../host/project-identity.js';
import { runCapture } from '../../capture/command.js';
import { transcriptWorkingState, turnsWorkingState } from '../../capture/working-state.js';
import { collectHandoffEvidence } from '../../capture/handoff-evidence.js';
import { readTranscriptEvidence } from '../../capture/transcript-evidence.js';
import { captureRuns, type SessionTurn } from '../../capture/transcript.js';
import { errorFields, errorMessage, log, type LineLog } from '../../../base/util/log.js';
import type { DeliveryRuntime } from '../../../base/session/delivery.js';
import {
  loadCursor,
  markUnread,
  runSessionWorker,
  saveTurnPosition,
  turnsToSave,
  unreadChats,
  type WorkerMode,
} from '../../capture/session-worker.js';
import {
  closeEndedSession,
  closeSnapshot,
  type HeldLog,
  heldLog,
  sessionEndWork as runSessionEnd,
  type SessionEndWork,
} from '../../../api/session-end.js';
import { isPointerSafeId } from '../../../base/util/session-id.js';
import { cliApiContext, cliInfra, type CliContext } from '../api-context.js';
import { workingFolder } from '../shared.js';
import { type CliFlags, type CommandContext, boolFlag, stringFlag } from '../flag-values.js';
import {
  appendSessionEndCloseLog,
  captureTarget,
  flushingOnExit,
  logSessionEndImport,
  reportSessionEndFailure,
} from '../hook-runtime.js';

export async function handleSessionEndWorker({
  hippoRoot,
  tenantId,
  flags,
}: CommandContext): Promise<void> {
  const logFile = stringFlag(flags, 'log-file') ?? null;
  const named = stringFlag(flags, 'close') ?? 'full';
  const close = CLOSES.find((known) => known === named);
  if (close === undefined) {
    appendSessionEndCloseLog(logFile, `skip: --close takes ${CLOSES.join(', ')}, not ${named}`);
    return;
  }
  if (close === 'notes') yieldToTheChat();
  const rules = ruleSwitch(flags);
  // Before the save, so a worker that dies in it still leaves the mark.
  if (rules && savingIsOff(tenantId, [rules.root, hippoRoot])) {
    markUnsavedChat(stringFlag(flags, 'session-id'));
  } else if (rules && switchedOn(rules.auto) && !envNoPlanPays()) {
    // When no plan paid for this chat, no later run on a plan may read it.
    markChat(flags);
  }
  await runSessionWorker(
    stringFlag(flags, 'session-id') ?? null,
    close,
    (mode) => sessionEndWork(hippoRoot, tenantId, flags, mode),
    (line, opts) => appendSessionEndCloseLog(logFile, line, opts),
  );
  // A hook that runs the save itself must not wait for model calls.
  if (rules === null || boolFlag(flags, 'no-run')) return;
  const { root, auto } = rules;
  if (switchedOn(auto)) {
    await runSessionWorker('rule-pages', close, (mode) => runRulesIfDue(root, tenantId, mode));
  } else if (close === 'full' && (auto === undefined || auto === 'no-plan')) {
    const { firstLook } = await import('../rules-auto.js');
    await firstLook(root, tenantId, auto);
  }
}

// A chat waits this long after a reply, so one run reads many messages.
const RUN_AFTER_MS = 10 * 60_000;

/** The global store and its switch, for a chat of Claude Code; null when rule pages have no part. */
function ruleSwitch(flags: CliFlags) {
  if (envReadOnly() || stringFlag(flags, 'runtime') !== 'claude-code') return null;
  const root = cliGlobalRoot();
  const file = readRuleBook(root);
  if (file.kind === 'unreadable') return null;
  return { root, auto: file.kind === 'book' ? file.book.auto : undefined };
}

/** Another tenant's chat counts as unsaved too: the rule page belongs to the default one. */
function savingIsOff(tenantId: string, roots: readonly string[]): boolean {
  if (tenantId !== DEFAULT_TENANT_ID) return true;
  try {
    return roots.some((root) => !loadConfig(root).capture.userMessages);
  } catch (error) {
    // Settings that hippo cannot read count as off, and the save goes on.
    log.debug(`session-end: settings not read: ${errorMessage(error)}`, errorFields(error));
    return true;
  }
}

function markChat(flags: CliFlags): void {
  const id = stringFlag(flags, 'session-id');
  const transcript = stringFlag(flags, 'transcript');
  if (id && transcript) {
    const at = cliInfra().clock().toISOString();
    markUnread({ id, file: path.resolve(transcript), at });
  }
}

async function runRulesIfDue(root: string, tenantId: string, mode: WorkerMode): Promise<void> {
  const now = cliInfra().clock().getTime();
  const due = (at: string): boolean => now - Date.parse(at) >= RUN_AFTER_MS;
  if (mode !== 'full' && !unreadChats().some((chat) => due(chat.at))) return;
  const [{ runRules }, { buildEveryPage }] = await Promise.all([
    import('../rules-auto.js'),
    import('../rules.js'),
  ]);
  await runRules({ root, tenantId, typedBuild: buildEveryPage });
}

const CLOSES: readonly WorkerMode[] = ['full', 'turn', 'notes'];

/** Not the lowest: a worker that waits long for a core holds the write lock meanwhile. */
function yieldToTheChat(): void {
  try {
    os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch (err) {
    log.debug(`session-end: priority not lowered: ${errorMessage(err)}`, errorFields(err));
  }
}

async function sessionEndWork(
  hippoRoot: string,
  tenantId: string,
  flags: CliFlags,
  mode: WorkerMode,
): Promise<void> {
  const logFile = stringFlag(flags, 'log-file') ?? null;
  const held = heldLog((line) => appendSessionEndCloseLog(logFile, line));
  const work = () => runSessionEndWork({ hippoRoot, tenantId, flags, mode, held });
  if (mode !== 'notes') return flushingOnExit(held, work);
  try {
    await work();
  } catch (err) {
    // Told here, so an end that waits behind this save still runs.
    reportSessionEndFailure(logFile, 'session-end: capture', err);
  }
}

interface RunSessionEndWorkOptions {
  readonly hippoRoot: string;
  readonly tenantId: string;
  readonly flags: CliFlags;
  readonly mode: WorkerMode;
  readonly held: HeldLog;
}

/** The worker's transcript reads; the root reads HIPPO_CAPTURE_SCRIPTED for them. */
function transcriptReads(transcriptPath: string | undefined) {
  const read = { scriptedIsHuman: envCaptureScripted() };
  return {
    readScan: (log: LineLog) =>
      transcriptPath ? readSessionScan(transcriptPath, log, read) : null,
    workingState: (log: LineLog) =>
      transcriptPath ? transcriptWorkingState(transcriptPath, log, read) : null,
  };
}

const WORKER_RUNTIMES: readonly DeliveryRuntime[] = ['claude-code', 'codex', 'copilot'];

function workerRuntime(flags: CliFlags): DeliveryRuntime {
  const named = stringFlag(flags, 'runtime');
  return WORKER_RUNTIMES.find((runtime) => runtime === named) ?? 'unknown';
}

function sessionCursor(
  flags: CliFlags,
  logLine: LineLog,
): SessionEndWork<SessionTurn, SessionScan>['cursor'] {
  return {
    toSave: ({ sessionId, transcriptPath, turns, close }, readAll) =>
      turnsToSave(turns, readAll ? null : loadCursor(sessionId, transcriptPath), close),
    save: ({ sessionId, transcriptPath, turns, close }) => {
      const how = { runtime: cursorRuntime(flags, close), close };
      saveTurnPosition(sessionId, transcriptPath, turns, logLine, how);
    },
  };
}

/** The folder's name in the home store, which marks a folder that has a store of its own. */
function nameOutside(ctx: CliContext, hippoRoot: string): ProjectRef {
  const project = ctx.infra.machine.projectIdentity(workingFolder(ctx));
  return isInitialized(hippoRoot) ? inGlobalStore(project) : project;
}

/** A compaction in a shared folder kept its snapshot in the person's home store. */
async function closeSnapshotAtHome(
  { config, tenantId }: CliContext,
  sessionId: string | null,
  logLine: LineLog,
): Promise<void> {
  const home = cliGlobalRoot();
  if (!config.sharedStore || !isInitialized(home)) return;
  await closeSnapshot(cliApiContext(home, tenantId), sessionId, logLine);
}

async function runSessionEndWork({
  hippoRoot,
  tenantId,
  flags,
  mode,
  held,
}: RunSessionEndWorkOptions): Promise<void> {
  const transcriptPath = stringFlag(flags, 'transcript');
  const logFile = stringFlag(flags, 'log-file') ?? null;
  const sessionId = stringFlag(flags, 'session-id') ?? null;
  const logLine: LineLog = (line, opts) => appendSessionEndCloseLog(logFile, line, opts);
  const ctx = cliApiContext(hippoRoot, tenantId);
  await runSessionEnd<SessionTurn, SessionScan>(ctx, {
    mode,
    ifDue: boolFlag(flags, 'if-due'),
    sessionId,
    transcriptPath,
    log: (line, opts) => appendSessionEndCloseLog(logFile, line, opts),
    held,
    sleep: () => sleepFolderStore(hippoRoot, tenantId, flags, logFile),
    importAgentNotes: () => logSessionEndImport(logFile, tenantId, transcriptPath),
    ...transcriptReads(transcriptPath),
    cursor: sessionCursor(flags, logLine),
    currentProject: () => nameOutside(ctx, hippoRoot),
    capture: async (into, turns, originProject, fromStart) => {
      const root = into === ctx ? hippoRoot : cliGlobalRoot();
      const read = { tenantId, flags, transcriptPath, turns, fromStart, mode };
      return captureInRuns(root, { ...read, originProject, saveMessages: into === ctx });
    },
    privateStore: async (scan, log) => {
      const { turns = [], personalSave = false } = scan ?? {};
      const chat = { tenantId, sessionId, turns, personalSave, ownRoot: hippoRoot };
      // Loaded here, so the hook that starts this worker does not load it.
      const home = await (await import('./private-chat.js')).storeOfChat({ ...chat, log, logFile });
      return home === null || home === undefined ? home : cliApiContext(home, tenantId);
    },
    digest: (scan, key, log) =>
      recordSessionDigest(hippoRoot, ctx.store, scan, { key, tenantId, log, config: ctx.config }),
    evidence: () => collectHandoffEvidence(workingFolder(ctx), 'unknown'),
    runtime: workerRuntime(flags),
    sessionEvidence: readTranscriptEvidence,
  });
  if (mode === 'full') await closeSnapshotAtHome(ctx, sessionId, logLine);
}

/** Sleeps the folder's own store; a failure goes to the session log, and capture runs
 * regardless. */
async function sleepFolderStore(
  hippoRoot: string,
  tenantId: string,
  flags: CliFlags,
  closeLogFile: string | null,
): Promise<boolean> {
  try {
    return await (await import('../sleep.js')).sleepStore({ hippoRoot, tenantId, args: [], flags });
  } catch (err) {
    // sleepStore writes its own failure line only once its log tee is open.
    reportSessionEndFailure(closeLogFile, 'session-end: sleep', err);
    return false;
  }
}

interface EndedCapture {
  readonly tenantId: string;
  readonly flags: CliFlags;
  readonly transcriptPath: string | undefined;
  readonly turns: readonly SessionTurn[] | undefined;
  readonly originProject: ProjectRef | undefined;
  readonly fromStart: boolean;
  /** The run's mode, not the flag: a worker also runs the requests other workers queued. */
  readonly mode: WorkerMode;
  /** True for the folder's own store: the global one never gets what the person typed. */
  readonly saveMessages: boolean;
}

/** The host that keeps a cursor name of its own. */
function chatRuntime(flags: CliFlags): 'codex' | 'cursor' | undefined {
  const named = stringFlag(flags, 'runtime');
  return named === 'codex' || named === 'cursor' ? named : undefined;
}

/** VS Code shares the Copilot CLI's hook line, and only it has a whole close per reply there. */
function cursorRuntime(flags: CliFlags, close: WorkerMode): string {
  const chat = chatRuntime(flags);
  return chat ?? (close === 'turn' ? 'vscode' : workerRuntime(flags));
}

/** Captures the turns in runs that capture reads whole; the first failure stops it, so the cursor
 * stays and the next save reads them all again. */
async function captureInRuns(store: string, ended: EndedCapture): Promise<boolean> {
  const { turns, fromStart, mode, flags } = ended;
  if (turns === undefined) return captureEndedSession(store, ended);
  // A save before a compaction reads all the agent said since the last one.
  const allReplies = mode === 'turn' && chatRuntime(flags) !== undefined;
  for (const [i, run] of captureRuns(turns, allReplies).entries()) {
    const part = { ...ended, turns: run, fromStart: fromStart && i === 0 };
    if (!(await captureEndedSession(store, part))) return false;
  }
  return true;
}

/** True when capture ran to the end, so a turn close may move its cursor past these turns. */
async function captureEndedSession(
  store: string,
  {
    tenantId,
    flags,
    transcriptPath,
    turns,
    originProject,
    fromStart,
    mode,
    saveMessages,
  }: EndedCapture,
): Promise<boolean> {
  const logFile = stringFlag(flags, 'log-file') ?? null;
  try {
    await runCapture(captureTarget(store, mode), {
      source: 'last-session',
      transcriptPath,
      // A reply save that worked leaves no line: the Codex wrapper prints the whole log at its start.
      logFile: mode === 'notes' ? null : logFile,
      dryRun: false,
      global: false,
      tenantId,
      originProject,
      sessionTurns: turns,
      sessionId: stringFlag(flags, 'session-id'),
      saveMessages,
      fromStart,
    });
    return true;
  } catch (err) {
    reportSessionEndFailure(logFile, 'session-end: capture', err);
    return false;
  }
}

/** The last step of a Codex session's end, on the id and the turns its rollout file holds. */
export async function closeCodexSession(
  ctx: CliContext,
  scan: SessionScan | null,
  ownStore: boolean,
  log: LineLog,
): Promise<void> {
  const id = scan?.codexSessionId ?? null;
  const sessionId = id !== null && isPointerSafeId(id) ? id : null;
  await closeEndedSession(ctx, {
    sessionId,
    turn: false,
    ownStore,
    workingState: () => turnsWorkingState(scan?.turns ?? []),
    chatStartedAt: scan?.chatStartedAt,
    evidence: () => collectHandoffEvidence(workingFolder(ctx), 'unknown'),
    log,
  });
  await closeSnapshotAtHome(ctx, sessionId, log);
}
