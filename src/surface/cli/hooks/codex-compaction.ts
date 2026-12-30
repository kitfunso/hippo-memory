// Both Codex compaction hooks: each starts a save of the turns since the last one. The second finds
// nothing new, or saves what a busy store refused the first.
import {
  readClaudeCodePostCompact,
  type CaptureInput,
} from '../../../base/session/capture-contract.js';
import { envCaptureScripted } from '../../../base/util/env.js';
import { isInitialized } from '../../../host/project-identity.js';
import { codexCompactionSkip } from '../../capture/codex-rollout.js';
import { appendPreCompactLog } from '../../capture/compact.js';
import { resolveJsonHookPaths } from '../../hooks-install/json-hooks.js';
import type { BoundedStdin } from '../stdin.js';
import { startTurnCapture } from './turn-capture.js';

/** Starts the save for a compaction that `codexCompactionSkip` let through, and logs it. */
export function saveCodexCompaction(
  event: 'PreCompact' | 'PostCompact',
  { sessionId, transcriptPath }: CaptureInput,
  hookLog: string,
): void {
  const { logFile } = resolveJsonHookPaths('codex');
  const failed = startTurnCapture({ sessionId, transcriptPath, logFile, runtime: 'codex' });
  appendPreCompactLog(hookLog, `codex ${event}: ${failed ?? 'save started'}`);
}

/** Codex's PostCompact sends no summary, so the transcript is read again instead. */
export function codexPostCompact(store: string, stdin: BoundedStdin, hookLog: string): void {
  const receipt = readClaudeCodePostCompact(stdin.text, stdin.timedOut, 'codex');
  let skip: string | null;
  if (!isInitialized(store)) skip = 'store not initialized';
  else if (receipt.status !== 'received') skip = receipt.reason;
  else skip = codexCompactionSkip(receipt.input, envCaptureScripted());
  if (receipt.status === 'received' && skip === null) {
    saveCodexCompaction('PostCompact', receipt.input, hookLog);
  } else {
    appendPreCompactLog(hookLog, `codex PostCompact: skip: ${skip}`);
  }
}
