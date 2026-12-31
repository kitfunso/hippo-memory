// Reads the end of a JSONL transcript at an offset: PreCompact and the session digest need its last
// lines only. Its head says when the chat began.
import * as fs from 'node:fs';
import { isJsonObjectLiteral, isJsonString, tryParseJson } from '../base/util/json.js';
import { errorFields, errorMessage, log } from '../base/util/log.js';
import { diskAgentFiles } from './agent-files.js';

/** Never read the whole transcript: PreCompact fires exactly when it's largest. */
export const PRE_COMPACT_TAIL_BYTES = 256 * 1024;
// The first line of a Codex chat holds its instructions, so it is long, but far below this.
const HEAD_BYTES = 1024 * 1024;

/** The last `capBytes` of a JSONL transcript, read at an offset and starting on a whole line so
 * every line parses. */
export function readTranscriptTail(
  transcriptPath: string,
  capBytes: number = PRE_COMPACT_TAIL_BYTES,
): string {
  const fd = fs.openSync(transcriptPath, 'r');
  try {
    return readOpenTranscriptTail(fd, { size: fs.fstatSync(fd).size, capBytes });
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * {@link readTranscriptTail} for a transcript the caller opened and sized, so the size and the
 * bytes come from one file.
 */
export function readOpenTranscriptTail(
  fd: number,
  { size, capBytes }: { readonly size: number; readonly capBytes: number },
): string {
  const start = Math.max(0, size - capBytes);
  const length = size - start;
  if (length <= 0) return '';

  // A seek that lands just after '\n' already starts a whole line and must keep it.
  let onLineBoundary = start === 0;
  if (!onLineBoundary) {
    const prevByte = Buffer.alloc(1);
    fs.readSync(fd, prevByte, 0, 1, start - 1);
    onLineBoundary = prevByte[0] === 0x0a; // '\n'
  }

  const buf = Buffer.alloc(length);
  fs.readSync(fd, buf, 0, length, start);
  const text = buf.toString('utf8');
  if (onLineBoundary) return text;
  // A read that lands mid-line drops the partial first line, so every line left parses as complete
  // JSON.
  const nl = text.indexOf('\n');
  return nl === -1 ? '' : text.slice(nl + 1);
}

function earliestTime(head: string): string | undefined {
  const times = head
    .split('\n')
    .map(tryParseJson)
    .map((line) => (isJsonObjectLiteral(line) ? line.timestamp : undefined))
    .map((at) => (isJsonString(at) ? Date.parse(at) : Number.NaN))
    .filter((time) => !Number.isNaN(time));
  return times.length > 0 ? new Date(Math.min(...times)).toISOString() : undefined;
}

/** {@link chatStart} of a chat whose bytes the caller holds. */
export function chatStartIn(chat: Buffer): string | undefined {
  return earliestTime(chat.toString('utf8', 0, HEAD_BYTES));
}

/** The earliest time at the head of a chat file, so when the chat began; a forked chat's copied lines
 * keep theirs. Unset when the file names none. */
export function chatStart(transcriptPath: string | null | undefined): string | undefined {
  if (!transcriptPath) return undefined;
  try {
    return earliestTime(diskAgentFiles.readHead(transcriptPath, HEAD_BYTES) ?? '');
  } catch (err) {
    log.warn(`cannot read when the chat began: ${errorMessage(err)}`, errorFields(err));
    return undefined;
  }
}
