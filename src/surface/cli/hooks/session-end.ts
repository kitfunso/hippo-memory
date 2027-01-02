// The SessionEnd hook: reads the payload inline, then hands the slow work to a detached worker
// before the host exits.
import * as fs from 'node:fs';
import { defaultSleepLogPath, resolveJsonHookPaths } from '../../hooks-install/json-hooks.js';
import { copilotTranscriptFor, leftToVscodesOwn } from '../../capture/copilot-transcript.js';
import { SESSION_ID_RE } from '../../../base/util/session-id.js';
import {
  closeOf,
  readReplyEnd,
  readSessionEnd,
  type CaptureInput,
  type HookRuntime,
  type ReplyEndInput,
  type SaveClose,
} from '../../../base/session/capture-contract.js';
import { envCaptureScripted } from '../../../base/util/env.js';
import { isSubagentPayload } from '../../../base/util/hook-payload.js';
import { errorFields, errorMessage, log } from '../../../base/util/log.js';
import {
  deliveryRuntimeOf,
  flushDeliveryRecorder,
  startDeliveryRecorder,
} from '../../../api/ledger-db.js';
import type { DeliveryRuntime } from '../../../base/session/delivery.js';
import type { DeliveryRecorder } from '../../../api/delivery/delivery-recorder.js';
import { normalizeHookPayload, readStdinBounded, type BoundedStdin } from '../stdin.js';
import { cliApiContext, cliHookRequest } from '../api-context.js';
import { type CliFlags, type CommandContext, boolFlag, stringFlag } from '../flag-values.js';
import {
  hookRuntime,
  hookStoreRoot,
  hostSessionId,
  leftToCursorsOwn,
  payloadCwdRoot,
  reportSessionEndFailure,
  spawnDetachedWorker,
} from '../hook-runtime.js';
import { handleSessionEndWorker } from './session-end-worker.js';

/** Copilot's and Codex's hook commands and OpenCode's plugin carry no path, since one quoted into
 * them would need escaping for each shell. Copilot's log goes where its hook table used to point,
 * Codex's where its wrapper logs, OpenCode's where its plugin's last-sleep reads. */
function runtimeLogFile(flags: CliFlags): string | null {
  const runtime = stringFlag(flags, 'runtime');
  if (runtime === 'copilot' || runtime === 'codex') return resolveJsonHookPaths(runtime).logFile;
  return runtime === 'opencode' ? defaultSleepLogPath() : null;
}

/** SessionEnd entry: TUI teardown kills children still running, so read stdin inline, spawn a
 * detached child that runs sleep then capture, and exit. The child logs to a file that the next
 * SessionStart reads via `hippo last-sleep`. */
export async function handleSessionEnd({
  hippoRoot,
  tenantId,
  flags,
}: CommandContext): Promise<void> {
  const runtime = hookRuntime(flags);
  const turn = boolFlag(flags, 'turn');
  if (turn && runtime === 'cursor') {
    const { handleCursorTurn } = await import('./cursor-turn.js');
    return handleCursorTurn();
  }
  const logFile = stringFlag(flags, 'log-file') ?? runtimeLogFile(flags);

  // Bounded read: extracts transcript_path + session_id for the detached worker's argv.
  const raw = await readStdinBounded();
  if (runtime === 'claude-code' && (await leftToCursorsOwn('session-end', raw.text))) return;
  // Read before normalizing: the Copilot CLI's agentStop shares this hook line, and camelCase keys
  // would pass as VS Code's.
  const named = stringFlag(flags, 'runtime');
  const reply = turn ? await replyEndInput(raw, named) : null;
  const close = reply?.close ?? closeOf(null, named, turn);
  if (close === null) return;
  const stdinText = normalizeHookPayload(raw.text);
  // Before the spawn, since the worker finds its store from the folder it inherits.
  const root = payloadCwdRoot(hippoRoot, stdinText, runtime);
  const input = reply ?? sessionEndInput(stdinText, raw.timedOut, runtime);
  // Only a host payload ends a session: a manual run and a reply's end (turn mode) are not
  // boundaries.
  const rec =
    !turn && input !== null && !input.manual
      ? await startSessionEndRecorder(root, tenantId, stdinText, runtime)
      : null;
  const sessionId = input?.sessionId ?? null;
  const transcriptPath = workerTranscriptPath(input, runtime);
  if (close === 'notes' && transcriptPath === null) return;
  const evidenceRuntime = deliveryRuntimeOf({ stdinText, runtime });

  const worker: SessionEndWorkerInput = {
    logFile,
    transcriptPath,
    sessionId,
    close,
    // OpenCode's session.idle comes after each reply; it names no session and has no end event.
    ifDue: stringFlag(flags, 'runtime') === 'opencode',
    runtime: evidenceRuntime,
  };
  await runSessionEndWorker(worker, { root, tenantId, flags, rec });
}

function workerTranscriptPath(input: CaptureInput | null, runtime: HookRuntime): string | null {
  const sessionId = input?.sessionId ?? null;
  // Resolved here because only this process saw the payload; the worker captures just the path it
  // is handed. Always a hook, so never scan: an empty stdin here is not a manual run. The Copilot
  // CLI's sessionEnd names no transcript, so its log is found by id.
  const named = input?.transcriptPath ?? null;
  return (
    (named !== null && fs.existsSync(named) ? named : null) ??
    (runtime === 'copilot' && sessionId ? copilotTranscriptFor(sessionId) : null)
  );
}

interface SessionEndRun {
  readonly root: string;
  readonly tenantId: string;
  readonly flags: CliFlags;
  readonly rec: DeliveryRecorder | null;
}

async function runSessionEndWorker(
  worker: SessionEndWorkerInput,
  { root, tenantId, flags, rec }: SessionEndRun,
): Promise<void> {
  const failed = <E>(err: E): void =>
    reportSessionEndFailure(worker.logFile, 'session-end: capture', err);
  try {
    const late = worker.close === 'notes' ? failed : undefined;
    spawnDetachedWorker('session-end', sessionEndWorkerArgs(worker), late);
  } catch (err) {
    // The person waits on this hook, and the next save reads the same words again.
    if (worker.close === 'notes') return failed(err);
    log.debug(
      `session-end: the worker did not spawn, running inline: ${errorMessage(err)}`,
      errorFields(err),
    );
    // Inline is the last resort, handed what the child's argv would have carried.
    try {
      await handleSessionEndWorker({
        hippoRoot: root,
        tenantId,
        args: [],
        flags: { ...inlineWorkerFlags(flags, worker), 'no-run': true },
      });
    } finally {
      await flushOnHook(rec, root, tenantId);
    }
    return;
  }
  if (worker.close === 'notes') return;
  // After the spawn, so a locked store delays only the row; the hook's short lock wait bounds it.
  await flushOnHook(rec, root, tenantId);
}

/** Flushes on the hook's own request, started after the spawn, so its short lock wait bounds the
 * row's write. */
async function flushOnHook(
  rec: DeliveryRecorder | null,
  root: string,
  tenantId: string,
): Promise<void> {
  await cliHookRequest(() =>
    flushDeliveryRecorder(rec, cliApiContext(hookStoreRoot(root), tenantId)),
  );
}

async function startSessionEndRecorder(
  root: string,
  tenantId: string,
  stdinText: string | undefined,
  runtime: HookRuntime,
): Promise<DeliveryRecorder | null> {
  return startDeliveryRecorder(cliApiContext(hookStoreRoot(root), tenantId), {
    stdinText,
    runtime,
    eventType: 'session-end',
    envSessionId: hostSessionId(),
  });
}

/** What the session-end payload named; null for one hippo refuses or one that never arrived, and
 * the worker then runs with neither value. */
function sessionEndInput(
  stdinText: string | undefined,
  timedOut: boolean,
  runtime: HookRuntime,
): CaptureInput | null {
  const receipt = readSessionEnd(stdinText, timedOut, runtime);
  if (receipt.status === 'received') return receipt.input;
  log.debug(`session-end: ${receipt.reason}`);
  return null;
}

function sessionEndWorkerArgs(o: SessionEndWorkerInput): string[] {
  const { logFile, transcriptPath, sessionId, close, ifDue, runtime } = o;
  const workerArgs: string[] = [process.argv[1], '__session-end-worker'];
  if (logFile) workerArgs.push('--log-file', logFile);
  if (transcriptPath) workerArgs.push('--transcript', transcriptPath);
  if (sessionId) workerArgs.push('--session-id', sessionId);
  workerArgs.push('--close', close);
  if (ifDue) workerArgs.push('--if-due');
  workerArgs.push('--runtime', runtime);
  return workerArgs;
}

type SessionEndWorkerInput = {
  logFile: string | null;
  transcriptPath: string | null;
  sessionId: string | null;
  close: SaveClose;
  /** Sleep only at the auto-sleep threshold. */
  ifDue: boolean;
  runtime: DeliveryRuntime;
};

/** The flags the detached worker would parse from its argv, so the inline run sees what the
 * child would have; the hook's own flags fill the gaps. */
function inlineWorkerFlags(flags: CliFlags, w: SessionEndWorkerInput): CliFlags {
  const out: CliFlags = {};
  const keep = (name: string, value: CliFlags[string] | null | undefined): void => {
    if (value) out[name] = value;
  };
  keep('log-file', w.logFile ?? stringFlag(flags, 'log-file'));
  keep('transcript', w.transcriptPath ?? stringFlag(flags, 'transcript'));
  keep('session-id', w.sessionId ?? stringFlag(flags, 'session-id'));
  keep('runtime', w.runtime);
  keep('close', w.close);
  if (w.ifDue) out['if-due'] = true;
  if (boolFlag(flags, 'dry-run')) out['dry-run'] = true;
  if (boolFlag(flags, 'no-learn')) out['no-learn'] = true;
  if (boolFlag(flags, 'no-share')) out['no-share'] = true;
  return out;
}

/** Null makes the hook a silent no-op, also for a session id that cannot name the lock file. */
async function replyEndInput(
  raw: BoundedStdin,
  runtime: string | undefined,
): Promise<ReplyEndInput | null> {
  // A sub-agent's Stop names its parent's session.
  if (isSubagentPayload(raw.text)) return null;
  const receipt = readReplyEnd(raw.text, raw.timedOut, runtime);
  if (receipt.status !== 'received' || !SESSION_ID_RE.test(receipt.input.sessionId)) return null;
  if (runtime === 'claude-code' && leftToVscodesOwn(receipt.input.transcriptPath)) return null;
  if (runtime === 'codex') {
    const { codexChatSkip } = await import('../../capture/codex-rollout.js');
    if (codexChatSkip(receipt.input, envCaptureScripted()) !== null) return null;
  }
  return receipt.input;
}
