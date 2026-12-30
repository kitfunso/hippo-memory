// Whether hippo may save from the rollout that a Codex compaction names.
import * as fs from 'node:fs';
import { NO_TRANSCRIPT_NAMED, type CaptureInput } from '../../base/session/capture-contract.js';
import { isJsonObjectLiteral, tryParseJson } from '../../base/util/json.js';
import { errorMessage } from '../../base/util/log.js';
import { codexProgram } from './transcript.js';

// The first line holds Codex's own instructions, so it is long, but far below this.
const FIRST_LINE_BYTES = 1024 * 1024;

/** The first line of `file`; null when it does not end inside the read. */
function firstLine(file: string): string | null {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(FIRST_LINE_BYTES);
    const end = head.subarray(0, fs.readSync(fd, head)).indexOf('\n');
    return end === -1 ? null : head.toString('utf8', 0, end);
  } finally {
    fs.closeSync(fd);
  }
}

/** Why a Codex compaction saves nothing, or null when its rollout is a person's chat. Codex sends a
 * sub-agent's compaction under its parent's session id, so only the rollout tells the two apart. */
export function codexCompactionSkip(input: CaptureInput, scriptedIsHuman: boolean): string | null {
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
