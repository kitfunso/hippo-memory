import { envCaptureScripted } from '../../../base/util/env.js';
import {
  readSessionScan,
  recordSessionDigest,
  type SessionScan,
} from '../../capture/session-digest.js';
import type { ProjectRef } from '../../../base/scope/project-identity.js';
import { runCapture } from '../../capture/command.js';
import { transcriptWorkingState, turnsWorkingState } from '../../capture/working-state.js';
import { collectHandoffEvidence } from '../../capture/handoff-evidence.js';
import { readTranscriptEvidence } from '../../capture/transcript-evidence.js';
import { tailSizedRuns, type SessionTurn } from '../../capture/transcript.js';
import type { LineLog } from '../../../base/util/log.js';
import type { DeliveryRuntime } from '../../../base/session/delivery.js';
import {
  loadTurnPosition,
  runSessionWorker,
  saveTurnPosition,
  turnsAfter,
  type WorkerMode,
} from '../../capture/session-worker.js';
import {
  closeEndedSession,
  type HeldLog,
  heldLog,
  sessionEndWork as runSessionEnd,
} from '../../../api/session-end.js';
import { isPointerSafeId } from '../../../base/util/session-id.js';
import { cliApiContext, type CliContext } from '../api-context.js';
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
  await runSessionWorker(
    stringFlag(flags, 'session-id') ?? null,
    boolFlag(flags, 'turn') ? 'turn' : 'full',
    (mode) => sessionEndWork(hippoRoot, tenantId, flags, mode),
    (line, opts) => appendSessionEndCloseLog(stringFlag(flags, 'log-file') ?? null, line, opts),
  );
}

async function sessionEndWork(
  hippoRoot: string,
  tenantId: string,
  flags: CliFlags,
  mode: WorkerMode,
): Promise<void> {
  const logFile = stringFlag(flags, 'log-file') ?? null;
  const held = heldLog((line) => appendSessionEndCloseLog(logFile, line));
  await flushingOnExit(held, () => runSessionEndWork({ hippoRoot, tenantId, flags, mode, held }));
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

function runSessionEndWork({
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
  return runSessionEnd<SessionTurn, SessionScan>(ctx, {
    mode,
    ifDue: boolFlag(flags, 'if-due'),
    sessionId,
    transcriptPath,
    log: (line, opts) => appendSessionEndCloseLog(logFile, line, opts),
    held,
    sleep: () => sleepFolderStore(hippoRoot, tenantId, flags, logFile),
    importAgentNotes: () => logSessionEndImport(logFile, tenantId, transcriptPath),
    ...transcriptReads(transcriptPath),
    cursor: {
      after: (id, file, turns) => turnsAfter(turns, loadTurnPosition(id, file)),
      save: (id, file, turns) => saveTurnPosition(id, file, turns, logLine, chatRuntime(flags)),
    },
    currentProject: () => ctx.infra.machine.projectIdentity(workingFolder(ctx)),
    capture: async (into, turns, originProject, fromStart) => {
      const root = into === ctx ? hippoRoot : ctx.reach?.global?.root;
      if (root === undefined) return false;
      const saveMessages = into === ctx;
      const ended = {
        tenantId,
        flags,
        transcriptPath,
        turns,
        originProject,
        fromStart,
        mode,
        saveMessages,
      };
      return captureInRuns(root, ended);
    },
    digest: (scan, key, log) =>
      recordSessionDigest(hippoRoot, ctx.store, scan, { key, tenantId, log, config: ctx.config }),
    evidence: () => collectHandoffEvidence(workingFolder(ctx), 'unknown'),
    runtime: workerRuntime(flags),
    sessionEvidence: readTranscriptEvidence,
  });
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

/** The host whose whole chat since the last save comes in one go, so its turns can be many. */
function chatRuntime(flags: CliFlags): 'codex' | 'cursor' | undefined {
  const named = stringFlag(flags, 'runtime');
  return named === 'codex' || named === 'cursor' ? named : undefined;
}

/** Captures one VS Code reply as it is, and a chat's many turns in runs that capture reads whole; the
 * first failure stops it, so the cursor stays and the next save reads them all again. */
async function captureInRuns(store: string, ended: EndedCapture): Promise<boolean> {
  const { turns, mode, flags, fromStart } = ended;
  if (mode !== 'turn' || turns === undefined || chatRuntime(flags) === undefined) {
    return captureEndedSession(store, ended);
  }
  for (const [i, run] of tailSizedRuns(turns).entries()) {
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
      logFile,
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
  await closeEndedSession(ctx, {
    sessionId: id !== null && isPointerSafeId(id) ? id : null,
    turn: false,
    ownStore,
    workingState: () => turnsWorkingState(scan?.turns ?? []),
    evidence: () => collectHandoffEvidence(workingFolder(ctx), 'unknown'),
    log,
  });
}
