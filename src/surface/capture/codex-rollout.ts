// Whether hippo may save from the rollout that a Codex hook names.
import * as fs from 'node:fs';
import { NO_TRANSCRIPT_NAMED, type CaptureInput } from '../../base/session/capture-contract.js';
import { isJsonObjectLiteral, tryParseJson } from '../../base/util/json.js';
import { errorMessage } from '../../base/util/log.js';
import { codexProgram } from './transcript.js';

// The first line holds Codex's own instructions, so it is long, but far below this.
const FIRST_LINE_BYTES = 1024 * 1024;
// Holds the usual first line, so a chat of another folder costs one small read.
const STEP_BYTES = 32 * 1024;

/** The first line of `file`, read in steps up to its end; null when it does not end inside
 * FIRST_LINE_BYTES. */
export function firstLine(file: string): string | null {
  const fd = fs.openSync(file, 'r');
  try {
    let head = Buffer.alloc(0);
    while (head.length < FIRST_LINE_BYTES) {
      const step = Buffer.alloc(STEP_BYTES);
      const read = fs.readSync(fd, step);
      const end = step.subarray(0, read).indexOf('\n');
      head = Buffer.concat([head, step.subarray(0, end === -1 ? read : end)]);
      // The end of the file ends its line too.
      if (end !== -1 || read === 0) return head.toString('utf8');
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** Why a Codex hook saves nothing, or null when its rollout is a person's chat. Codex names a
 * sub-agent by its parent's session id, so only the rollout tells the two apart. */
export function codexChatSkip(input: CaptureInput, scriptedIsHuman: boolean): string | null {
  if (input.manual) return 'no payload on stdin';
  const { transcriptPath } = input;
  if (transcriptPath === null) return NO_TRANSCRIPT_NAMED;
  let head: string | null;
  try {
    head = firstLine(transcriptPath);
  } catch (err) {
    return `the transcript cannot be read: ${errorMessage(err)}`;
  }
  const meta = tryParseJson(head ?? '');
  if (!isJsonObjectLiteral(meta) || meta.type !== 'session_meta') {
    return `not a Codex rollout hippo can read: ${transcriptPath}`;
  }
  const program = codexProgram(meta);
  if (program === null || (program === 'exec' && scriptedIsHuman)) return null;
  return `the session is run by a program (${program})`;
}
