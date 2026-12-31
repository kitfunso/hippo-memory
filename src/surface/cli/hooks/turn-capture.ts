// Starts the detached save of a chat's new turns, for a host event that does not end the chat.
import type { HookRuntime, SaveClose } from '../../../base/session/capture-contract.js';
import { errorMessage } from '../../../base/util/log.js';
import { isPointerSafeId } from '../../../base/util/session-id.js';
import { spawnDetachedWorker } from '../hook-runtime.js';

export interface TurnCapture {
  readonly sessionId: string | null;
  readonly transcriptPath: string | null;
  readonly logFile: string;
  readonly runtime: HookRuntime;
  readonly close?: SaveClose;
}

/** Starts the worker, or says why it did not. It never saves in this process: the person waits on
 * the hook, and the next event reads the same turns again. */
export function startTurnCapture(turn: TurnCapture): string | null {
  const { sessionId, transcriptPath, logFile, runtime, close = 'turn' } = turn;
  if (sessionId === null || !isPointerSafeId(sessionId)) {
    return 'skip: the payload names no session id that can name a file';
  }
  if (transcriptPath === null) return 'skip: no transcript to read';
  try {
    spawnDetachedWorker('session-end', [
      process.argv[1],
      '__session-end-worker',
      '--log-file',
      logFile,
      '--transcript',
      transcriptPath,
      '--session-id',
      sessionId,
      '--close',
      close,
      '--runtime',
      runtime,
    ]);
    return null;
  } catch (err) {
    return `the save did not start: ${errorMessage(err)}`;
  }
}
