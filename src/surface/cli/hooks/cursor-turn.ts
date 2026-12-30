// Cursor's hooks: each message goes to hippo's turn file and a detached worker saves it; a compaction
// takes its snapshot from that file.
import * as fs from 'node:fs';
import {
  isStringValue,
  readCursorHook,
  type CursorInput,
} from '../../../base/session/capture-contract.js';
import { hookPayloadString } from '../../../base/util/hook-payload.js';
import { errorMessage } from '../../../base/util/log.js';
import { processHomes } from '../../../host/agent-homes.js';
import { tryReadJsonFile } from '../../../host/json-file.js';
import { getHippoRoot, isInitialized } from '../../../host/project-identity.js';
import { appendPreCompactLog, type PreCompactOptions } from '../../capture/compact.js';
import { cursorSession, keepCursorMessage } from '../../capture/cursor-turns.js';
import { turnFile } from '../../capture/session-worker.js';
import { resolveJsonHookPaths } from '../../hooks-install/json-hooks.js';
import { holdsCursorHooks } from '../../hooks-install/rules/cursor-hooks.js';
import { cursorHooksLogPath } from '../../hooks-install/rules/shared.js';
import { cliGlobalRoot } from '../cli-global.js';
import { readStdinBounded, type BoundedStdin } from '../stdin.js';
import { startTurnCapture } from './turn-capture.js';

const say = (line: string): void => appendPreCompactLog(cursorHooksLogPath(processHomes()), line);

interface CursorChat {
  readonly input: CursorInput;
  readonly session: string;
}

/** The chat a payload belongs to, with this process moved to its folder; else why hippo saves
 * nothing. Cursor starts a user's hooks in ~/.cursor. */
function openCursorChat({ text, timedOut }: BoundedStdin): CursorChat | string {
  const receipt = readCursorHook(text, timedOut);
  if (receipt.status !== 'received') return receipt.reason;
  const { input } = receipt;
  try {
    process.chdir(input.cwd);
  } catch (err) {
    return `the workspace folder cannot be entered: ${errorMessage(err)}`;
  }
  if (!isInitialized(getHippoRoot()) && !isInitialized(cliGlobalRoot())) {
    return 'no hippo store in this folder, and no global one';
  }
  return { input, session: cursorSession(input.sessionId, process.cwd()) };
}

/** Starts the save of what the chat's turn file holds since the last one; says how that went. */
function startSave(session: string): string {
  const { logFile } = resolveJsonHookPaths('cursor');
  const transcriptPath = turnFile(session);
  const runtime = 'cursor';
  return (
    startTurnCapture({ sessionId: session, transcriptPath, logFile, runtime }) ?? 'save started'
  );
}

/** beforeSubmitPrompt and afterAgentResponse. Cursor waits for the answer, so it goes out first, and
 * it always lets the prompt through. */
export async function handleCursorTurn(): Promise<void> {
  const stdin = await readStdinBounded();
  const event = hookPayloadString(stdin.text, 'hook_event_name');
  console.log(event === 'afterAgentResponse' ? '{}' : '{"continue":true}');
  const chat = openCursorChat(stdin);
  if (isStringValue(chat)) return say(`${event ?? 'unreadable payload'}: skip: ${chat}`);
  const { input, session } = chat;
  if (input.event === 'pre-compact') return say(`${event}: skip: this command saves messages`);
  try {
    const kept = keepCursorMessage(input, session, process.cwd());
    say(`${event}: ${kept}; ${startSave(session)}`);
  } catch (err) {
    say(`${event}: message not kept: ${errorMessage(err)}`);
  }
}

/** What a preCompact hook run saves its snapshot from, in the fields PreCompact reads; null when
 * there is nothing to save. */
export async function cursorCompaction(): Promise<
  | (BoundedStdin & {
      readonly logFile: string;
      readonly steps: Pick<PreCompactOptions, 'afterSnapshot'>;
    })
  | null
> {
  const stdin = await readStdinBounded();
  console.log('{}');
  const skip = (why: string): null => {
    say(`preCompact: skip: ${why}`);
    return null;
  };
  const chat = openCursorChat(stdin);
  if (isStringValue(chat)) return skip(chat);
  const { input, session } = chat;
  if (input.event !== 'pre-compact') return skip('this command saves at a compaction');
  const file = turnFile(session);
  if (file === null || !fs.existsSync(file)) return skip('no message of this chat was kept yet');
  const payload = {
    session_id: session,
    transcript_path: file,
    cwd: process.cwd(),
    trigger: input.trigger,
  };
  return {
    text: JSON.stringify(payload),
    timedOut: false,
    logFile: cursorHooksLogPath(processHomes()),
    steps: { afterSnapshot: () => say(`preCompact: ${startSave(session)}`) },
  };
}

/** Cursor can also run the hooks of Claude Code's settings.json. Beside hippo's own Cursor hooks those
 * would save each chat twice, so they do nothing there. */
export function cursorRunsItsOwn(verb: string): boolean {
  const { settings } = resolveJsonHookPaths('cursor');
  if (!fs.existsSync(settings) || !holdsCursorHooks(tryReadJsonFile(settings), verb)) return false;
  say(`${verb}: skip: a Claude Code hook, and hippo's own Cursor hooks save this chat`);
  return true;
}
