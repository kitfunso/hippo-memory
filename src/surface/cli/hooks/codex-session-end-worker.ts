// The Codex wrapper's session-end worker (`__codex-session-end-worker`): sleep, then capture and
// digest the rollout.
import * as path from 'node:path';
import { envCaptureScripted } from '../../../base/util/env.js';
import { resolveCodexSessionTranscript } from '../../capture/codex-session.js';
import { resolveCodexWrapperPaths } from '../../hooks-install/codex-wrapper.js';
import { readSessionScan, recordSessionDigest } from '../../capture/session-digest.js';
import { runCapture, sessionFromName, type CaptureOptions } from '../../capture/command.js';
import type { SessionTurn } from '../../capture/transcript.js';
import type { LineLog } from '../../../base/util/log.js';
import { inGlobalStore, type ProjectRef } from '../../../base/scope/project-identity.js';
import { isInitialized, resolveProjectIdentity } from '../../../host/project-identity.js';
import { cliApiContext, cliConfig, cliStore } from '../api-context.js';
import { type CliFlags, type CommandContext, parseCountFlag, stringFlag } from '../flag-values.js';
import {
  appendSessionEndCloseLog,
  captureTarget,
  hookStoreRoot,
  logSessionEndImport,
  reportSessionEndFailure,
} from '../hook-runtime.js';

export async function handleCodexSessionEndWorker({
  hippoRoot,
  tenantId,
  flags,
}: CommandContext): Promise<void> {
  const logFile = stringFlag(flags, 'log-file') ?? null;
  // Like the other hooks: project store, else global; a folder with neither must not get one made.
  const store = hookStoreRoot(hippoRoot);
  if (!isInitialized(store)) {
    appendSessionEndCloseLog(logFile, 'skip: no hippo store for this folder or globally', {
      startFresh: true,
    });
    return;
  }

  await sleepCodexProjectStore(hippoRoot, tenantId, logFile);
  await captureCodexTranscript({ hippoRoot, tenantId, store, flags, logFile });
}

async function sleepCodexProjectStore(
  hippoRoot: string,
  tenantId: string,
  logFile: string | null,
): Promise<void> {
  // Sleeping the global store from here would learn this folder's git commits into it; it has its
  // own daily sleep.
  if (isInitialized(hippoRoot)) {
    try {
      await (
        await import('../sleep.js')
      ).sleepStore({
        hippoRoot,
        tenantId,
        args: [],
        flags: logFile ? { 'log-file': logFile } : {},
      });
    } catch (err) {
      reportSessionEndFailure(logFile, 'codex session-end: sleep', err);
    }
  } else {
    appendSessionEndCloseLog(logFile, 'skip sleep: this folder has no store of its own', {
      startFresh: true,
    });
    await logSessionEndImport(logFile, tenantId, undefined);
  }
}

interface CodexStoreOptions {
  readonly hippoRoot: string;
  readonly tenantId: string;
  readonly store: string;
  readonly logFile: string | null;
}

interface CaptureCodexTranscriptOptions extends CodexStoreOptions {
  readonly flags: CliFlags;
}

async function captureCodexTranscript({
  hippoRoot,
  tenantId,
  store,
  flags,
  logFile,
}: CaptureCodexTranscriptOptions): Promise<void> {
  try {
    const transcriptPath = codexTranscriptPath(flags);
    // No Codex transcript must not fall through to the scan of Claude Code projects.
    if (!transcriptPath) {
      appendSessionEndCloseLog(logFile, 'skip capture: no Codex transcript for this session');
      return;
    }
    await captureCodexRollout({ hippoRoot, tenantId, store, logFile }, transcriptPath);
  } catch (err) {
    reportSessionEndFailure(logFile, 'codex session-end: transcript scan or digest', err);
  }
}

function codexTranscriptPath(flags: CliFlags): string | undefined {
  const codexHome = stringFlag(flags, 'codex-home') ?? resolveCodexWrapperPaths().codexHome;
  const historyPath = stringFlag(flags, 'history-path') ?? path.join(codexHome, 'history.jsonl');
  const startOffsetBytes = parseCountFlag(flags, 'start-offset');
  const startedAtMs = parseCountFlag(flags, 'started-at') || Date.now();
  return (
    resolveCodexSessionTranscript({
      codexHome,
      historyPath,
      startOffsetBytes,
      startedAtMs,
      cwd: process.cwd(),
    }) ?? undefined
  );
}

/** Runs after the sleep, which can merge a note of a reply save, so only the cursor tells it apart. */
async function captureFreshTurns(
  store: string,
  turns: readonly SessionTurn[],
  transcriptPath: string,
  options: CaptureOptions,
  logLine: LineLog,
): Promise<void> {
  // Loaded here, so the wrapper that starts Codex does not load it.
  const { loadCursor, saveTurnPosition, turnsToSave } =
    await import('../../capture/session-worker.js');
  const sessionId = sessionFromName(transcriptPath);
  const target = captureTarget(store, 'full');
  // The follow-up model judges a whole chat.
  const readAll = target.config.capture.followUpRules === 'model';
  const cursor = readAll ? null : loadCursor(sessionId, transcriptPath);
  const fresh = turnsToSave(turns, cursor, 'full');
  const { captureRuns } = await import('../../capture/transcript.js');
  for (const [i, run] of captureRuns(fresh.turns).entries()) {
    const fromStart = fresh.fromStart && i === 0;
    await runCapture(target, { ...options, sessionTurns: run, fromStart });
  }
  const moved = { runtime: 'codex', close: 'full' } as const;
  saveTurnPosition(sessionId, transcriptPath, turns, logLine, moved);
}

/** The folder's name in the home store, which marks a folder that has a store of its own. */
function nameOutside(hasStore: boolean): ProjectRef {
  const project = resolveProjectIdentity(process.cwd());
  return hasStore ? inGlobalStore(project) : project;
}

async function captureCodexRollout(
  { hippoRoot, tenantId, store: usual, logFile }: CodexStoreOptions,
  transcriptPath: string,
): Promise<void> {
  const digestLog: LineLog = (message, opts) => appendSessionEndCloseLog(logFile, message, opts);
  const scan = readSessionScan(transcriptPath, digestLog, {
    scriptedIsHuman: envCaptureScripted(),
  });
  const sessionId = sessionFromName(transcriptPath);
  // Loaded here, after the scan, so the wrapper that starts Codex does not load it.
  const { storeOfChat } = await import('./private-chat.js');
  const { turns = [], personalSave = false } = scan ?? {};
  const chat = { tenantId, sessionId, turns, personalSave, ownRoot: hippoRoot };
  const home = await storeOfChat({ ...chat, log: digestLog, logFile });
  if (home === null) return;
  const store = home ?? usual;
  const captureOpts: CaptureOptions = {
    source: 'last-session',
    transcriptPath,
    logFile,
    dryRun: false,
    global: false,
    tenantId,
    originProject: store === hippoRoot ? undefined : nameOutside(home !== undefined),
    saveMessages: store === hippoRoot,
  };
  try {
    if (scan === null) await runCapture(captureTarget(store, 'full'), captureOpts);
    else await captureFreshTurns(store, scan.turns, transcriptPath, captureOpts, digestLog);
  } catch (err) {
    reportSessionEndFailure(logFile, 'codex session-end: capture', err);
  }
  // The Codex wrapper passes no session id, so the rollout file names the session.
  const digestOpts = {
    key: sessionId,
    // Releases up to 3.42.0 keyed the digest by the whole file name.
    heldKey: path.basename(transcriptPath, '.jsonl'),
    tenantId,
    log: digestLog,
    config: cliConfig(hippoRoot),
  };
  // The digest goes into the folder's store, which a private chat stays out of.
  if (home === undefined) {
    await recordSessionDigest(hippoRoot, cliStore(hippoRoot), scan, digestOpts);
  }
  // Loaded here, after the capture, so the wrapper that starts Codex does not load it.
  const { closeCodexSession } = await import('./session-end-worker.js');
  const ownStore = store === hippoRoot;
  await closeCodexSession(cliApiContext(store, tenantId), scan, ownStore, digestLog);
}
