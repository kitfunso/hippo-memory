// What the hook commands share: session id, store choice, delivery recorder, session-end log and
// store-busy handling.

export { hostSessionId } from '../../base/util/env.js';
import { envReadOnly, noModelLine } from '../../base/util/env.js';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { spawn } from 'node:child_process';
import type { HookRuntime } from '../../base/session/capture-contract.js';
import { bookTokenUse } from '../../api/ledger-db.js';
import { sessionPilotArm } from '../../api/pilot-arm.js';
import {
  cliClaimFolderRows,
  cliDetached,
  cliFolder,
  cliInfra,
  cliLedgerReach,
  cliSyncOptions,
  cliMachine,
} from './api-context.js';
import { detachedEmbedder } from '../../api/embeddings.js';
import type { CaptureTarget } from '../capture/command.js';
import type { WorkerMode } from '../capture/session-worker.js';
import { llmFromEnv } from '../../infra/ports.js';
import { llmRoute } from '../../infra/llm-route.js';
import {
  hookPayloadSessionId,
  hookPayloadString,
  isSubagentPayload,
} from '../../base/util/hook-payload.js';
import type { HeldLog } from '../../api/session-end.js';
import { summaryLine } from '../../base/memory/agent-memory-report.js';
import { getHippoRoot, isInitialized, rememberProjectFolder } from '../../host/project-identity.js';
import {
  errorMessage,
  log,
  errorFields,
  formatFields,
  sanitizeLogMessage,
  type LogFields,
} from '../../base/util/log.js';
import { type CliFlags, stringFlag } from './flag-values.js';
import { PRIVATE_DIR } from '../../host/private-dir.js';
import { isPrivateChat } from '../../host/private-chat.js';
import { isSharedStore } from '../../host/config-file.js';
import { cliGlobalRoot } from './cli-global.js';

/**
 * Detached worker (internal `__session-end-worker`): counts re-reads, runs sleep, then capture; one
 * stage failing does not block the other.
 */
/**
 * A folder without its own store never sleeps at session end, so its project's agent notes go to
 * the global store here.
 */
export async function logSessionEndImport(
  logFile: string | null,
  tenantId: string,
  transcriptPath: string | undefined,
): Promise<void> {
  try {
    const sync = cliSyncOptions(tenantId, cliMachine());
    const { importAtSessionEnd } = await import('../../api/agent-memories.js');
    const report = await importAtSessionEnd(process.cwd(), transcriptPath, sync);
    const line = summaryLine(report);
    if (line !== null) appendSessionEndCloseLog(logFile, line);
    for (const warning of report.warnings) {
      appendSessionEndCloseLog(logFile, `agent memories: ${warning}`);
    }
  } catch (err) {
    appendSessionEndCloseLog(logFile, `agent memory import failed: ${errorMessage(err)}`, {
      fields: errorFields(err),
    });
  }
}

const FAILED = '[hippo] sleep failed: ';

/** The line of a failed sleep; it names the store, since the next session may be another project's. */
export function sleepFailedLine(hippoRoot: string, reason: string): string {
  return `${FAILED}${hippoRoot}: ${reason}`;
}

/** What each failed sleep in the log says went wrong. */
export function sleepFailures(logText: string): string[] {
  const lines = logText.split(/\r?\n/).filter((line) => line.startsWith(FAILED));
  return lines.map((line) => line.slice(FAILED.length).trim());
}

/** Starts what a worker logs for the person, who reads it at the next chat start. */
export const FOR_THE_PERSON = 'for the person: ';

/** Each such line in the log, once. */
export function personLines(logText: string): string[] {
  const parts = logText.split(/\r?\n/).map((line) => line.split(` ${FOR_THE_PERSON}`)[1]);
  return [...new Set(parts.filter((part) => part !== undefined))];
}

const CAPTURE_FAILED = 'session-end: capture failed: ';
const KEPT_CAPTURE_FAILURES = 20;

/** Starts the log again with `line`, but keeps the newest failed captures, and the lines for the
 * person and the failed sleeps no session has shown yet; a new sleep of `sleeping` replaces that store's own. */
export function startSleepLog(logFile: string, line: string, sleeping?: string): void {
  const before = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  const kept = sleepFailures(before)
    .filter((failure) => sleeping === undefined || !failure.startsWith(`${sleeping}: `))
    .map((failure) => `${FAILED}${failure}\n`);
  const captures = before
    .split(/\r?\n/)
    .filter((old) => old.includes(CAPTURE_FAILED) || old.includes(` ${FOR_THE_PERSON}`))
    .slice(-KEPT_CAPTURE_FAILURES)
    .map((old) => `${old}\n`);
  fs.writeFileSync(logFile, `${[...kept, ...captures].join('')}${line}\n`, 'utf8');
}

/**
 * Best-effort log line for the handleSessionEndWorker snapshot-close step: sleepStore/runCapture
 * restore their console tee before this runs, so console.log would be lost under the worker's
 * `stdio: 'ignore'`; write to the file directly. */
export function appendSessionEndCloseLog(
  logFile: string | null,
  message: string,
  opts: { startFresh?: boolean; fields?: LogFields } = {},
): void {
  if (!logFile) return;
  try {
    fs.mkdirSync(path.dirname(logFile), PRIVATE_DIR);
    // sanitizeLogMessage: `message` interpolates the payload-controlled session_id, the same
    // log-forgery guard appendPreCompactLog applies.
    const text = sanitizeLogMessage(`${message}${formatFields(opts.fields)}`);
    const line = `[hippo] ${new Date().toISOString()} ${text}`;
    if (opts.startFresh) startSleepLog(logFile, line);
    else fs.appendFileSync(logFile, `${line}\n`, 'utf8');
  } catch (err) {
    // A log-write failure must never fail the hook, but a log that never fills is told.
    log.warn(`session-end log not written: ${errorMessage(err)}`, errorFields(err));
  }
}

/** Starts `workerArgs` as a detached child that outlives the host's teardown; `name` labels a
 * failed start, which `failed` takes instead when the caller has a log of its own. */
export function spawnDetachedWorker(
  name: string,
  workerArgs: readonly string[],
  failed?: (err: Error) => void,
): void {
  const child = spawn(process.execPath, workerArgs, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  // With no 'error' listener an async spawn failure is an uncaught exception.
  child.on('error', (err) => {
    if (failed) return failed(err);
    log.warn(`hippo ${name}: the worker did not start: ${errorMessage(err)}`, errorFields(err));
  });
  child.unref();
}

/** Runs `run` with the held lines written on exit too, as sleep may end the process before the
 * run writes them. */
export async function flushingOnExit(held: HeldLog, run: () => Promise<void>): Promise<void> {
  process.once('exit', held.flush);
  try {
    await run();
  } finally {
    process.off('exit', held.flush);
  }
}

/**
 * A session-end step that failed: one warn line, and the same text in the session log, the only
 * place a detached worker's output survives.
 */
export function reportSessionEndFailure<E>(logFile: string | null, step: string, err: E): void {
  const line = `${step} failed: ${errorMessage(err)}`;
  log.warn(line, errorFields(err));
  appendSessionEndCloseLog(logFile, line, { fields: errorFields(err) });
}

/**
 * Compaction drops the pinned blocks the per-prompt hook injected, so record a `reset` for the
 * payload's session and the next prompt injects again. `requiredSource` limits it to payloads
 * with that `source`; best-effort and silent on a malformed payload. */
export async function resetHookInjection(
  hippoRoot: string,
  tenantId: string,
  stdinText: string | undefined,
  requiredSource: string | null,
): Promise<void> {
  const sessionId = hookPayloadSessionId(stdinText, requiredSource);
  // A sub-agent's compaction leaves its parent's context, and the blocks in it, as they were.
  if (sessionId === null || isSubagentPayload(stdinText)) return;
  await bookTokenUse(
    {
      tenantId,
      sessionId,
      surface: 'hook',
      event: 'reset',
      items: 0,
      tokens: 0,
    },
    cliLedgerReach(hippoRoot),
  );
}

/**
 * Store a hook writes to: the project store, else an existing global one, else the project path
 * (skipped: hooks must not create a store). Pre-compact and compact-resume must agree, or a
 * snapshot is looked for in the other store. */
export function hookStoreRoot(hippoRoot: string): string {
  const own = isInitialized(hippoRoot);
  const globalRoot = cliGlobalRoot();
  if (!isInitialized(globalRoot)) return hippoRoot;
  if (!envReadOnly()) {
    const folder = path.dirname(hippoRoot);
    // Its notes go to the shared store under this folder's id, which a rename must not change.
    if (!own) rememberProjectFolder(folder);
    cliClaimFolderRows(folder);
  }
  return own ? hippoRoot : globalRoot;
}

/** The store a hook of this chat writes to; null for a private chat with no private place. */
export async function chatStoreRoot(
  ownRoot: string,
  sessionId: string | null,
): Promise<string | null> {
  if (!isPrivateChat(sessionId)) return hookStoreRoot(ownRoot);
  // Loaded only here, so every other hook starts without it.
  return (await import('./private-store.js')).privateStoreRoot(ownRoot);
}

export interface CompactionStores {
  /** For what the agent says: the person's home store when `books` is shared. */
  readonly notes: string;
  /** chatStoreRoot, which counts what the hook prints and knows the pilot's arm. */
  readonly books: string;
}

/** Where the hooks of a compaction write; null when the chat is saved nowhere. */
export async function compactionStores(
  ownRoot: string,
  sessionId: string | null,
): Promise<CompactionStores | null> {
  const books = await chatStoreRoot(ownRoot, sessionId);
  if (books === null) return null;
  const notes = isSharedStore(books)
    ? (await import('./private-store.js')).privateStoreRoot(ownRoot)
    : books;
  return notes === null ? null : { notes, books };
}

/**
 * `--runtime copilot`, or `--format copilot` on `hippo context`, marks a Copilot hook, and
 * `--runtime` names Codex and Cursor too: the flag decides, never the payload.
 */
export function hookRuntime(flags: CliFlags): HookRuntime {
  const named = stringFlag(flags, 'runtime');
  if (named === 'codex' || named === 'cursor') return named;
  return named === 'copilot' || stringFlag(flags, 'format') === 'copilot'
    ? 'copilot'
    : 'claude-code';
}

/**
 * A Copilot or Cursor hook's project root, from the payload's `cwd`, since those hosts run
 * user-level hooks in a folder of their own; other runtimes keep `hippoRoot`.
 */
export function payloadCwdRoot(
  hippoRoot: string,
  stdinText: string | undefined,
  runtime: HookRuntime,
): string {
  const moves = runtime === 'copilot' || runtime === 'cursor';
  const cwd = moves ? hookPayloadString(stdinText, 'cwd') : null;
  if (cwd === null || cwd.trim() === '') return hippoRoot;
  try {
    // Moving, not just re-rooting, keeps project identity, scope, handoff evidence and the
    // session-end worker on that folder too.
    process.chdir(cwd);
  } catch (err) {
    log.warn(
      `hippo: payload cwd ${cwd} is not usable, so the hook stays in ${process.cwd()}: ${errorMessage(err)}`,
      errorFields(err),
    );
    return hippoRoot;
  }
  return getHippoRoot(process.cwd());
}

/** Whether Cursor runs this Claude Code hook although hippo's own Cursor hooks save the chat. */
export async function leftToCursorsOwn(
  verb: string,
  stdinText: string | undefined,
): Promise<boolean> {
  if (hookPayloadString(stdinText, 'cursor_version') === null) return false;
  const { cursorRunsItsOwn } = await import('./hooks/cursor-turn.js');
  return cursorRunsItsOwn(verb);
}

/** Whether this session sits in the pilot's holdout arm; off at rate 0 and with no session id. */
export async function inPilotHoldout(
  hippoRoot: string,
  tenantId: string,
  sessionId: string | undefined,
  opts: { write: boolean },
): Promise<boolean> {
  const reach = cliLedgerReach(hippoRoot);
  return (await sessionPilotArm(tenantId, sessionId, opts.write, { reach })) === 'holdout';
}

/** What capture writes into for a store folder: its port, its config, what embeds the new rows,
 * and the model a whole capture asks for follow-up rules when the folder's config turns it on. */
export function captureTarget(root: string, mode: WorkerMode): CaptureTarget {
  const folder = cliFolder(root);
  // A per-reply capture sees only the turns since the last reply, and would pay for a call per reply.
  const askModel = mode === 'full' && folder.config.capture.followUpRules === 'model';
  const llm = askModel ? llmFromEnv() : undefined;
  const route = askModel ? llmRoute() : undefined;
  return {
    root,
    store: folder.store,
    config: folder.config,
    embed: detachedEmbedder(folder, cliInfra(), cliDetached()),
    // Loaded only when a rule was retired: a hook starts without it.
    dropRetiredCopies: async (reversals, project) =>
      (await import('./retired-copies.js')).dropRetiredCopies(root, reversals, project),
    llm,
    llmModel: route?.kind === 'endpoint' ? route.model : undefined,
    llmMissing:
      askModel && llm === undefined
        ? noModelLine('capture.followUpRules is "model"', 'follow-up rules')
        : undefined,
  };
}
