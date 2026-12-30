// hippo's own copy of a Cursor chat: one screened line for each message, in the shape hippo reads
// from a Claude Code transcript. Cursor documents no format for its own transcript.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { CursorInput } from '../../base/session/capture-contract.js';
import { truncateCodePointSafe } from '../../base/util/code-point-cut.js';
import { maskEmails, redactSecretsWide } from '../../base/util/secret-detect.js';
import { PRIVATE_DIR } from '../../host/private-dir.js';
import { readTranscriptTail } from '../../infra/transcript-tail.js';
import { withoutBold } from './extract.js';
import { turnFile } from './session-worker.js';

const MAX_MESSAGE_CHARS = 256 * 1024;
/** Always holds the last whole line, whatever JSON does to the characters of a message. */
const REPEAT_WINDOW_BYTES = 2 * 1024 * 1024;

const hexOf = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The name hippo keeps this chat under while it is open in `folder`. The folder is part of it, so
 * a chat that moves to another project takes none of its text along. */
export function cursorSession(conversationId: string, folder: string): string {
  const name = process.platform === 'win32' ? folder.toLowerCase() : folder;
  return `${conversationId}-${hexOf(name).slice(0, 8)}`;
}

// Wide: a pasted command can carry `--token <value>`.
const masked = (text: string): string => maskEmails(redactSecretsWide(text));

/** A bold marker can split a key, so the text is screened without them too, and stays that way when
 * this masks something more. */
function screened(text: string): string {
  const once = masked(text);
  const plain = withoutBold(once);
  const again = masked(plain);
  return again === plain ? once : again;
}

/** Adds one message to the chat's turn file, unless its last lines hold it; says which it did. */
export function keepCursorMessage(
  { event, text, turnId }: Extract<CursorInput, { readonly text: string }>,
  session: string,
  folder: string,
): string {
  const file = turnFile(session);
  if (file === null) throw new Error(`${session} cannot name a file`);
  const clean = screened(text);
  const kept = truncateCodePointSafe(clean, MAX_MESSAGE_CHARS);
  const type = event === 'prompt' ? 'user' : 'assistant';
  const uuid = hexOf(`${turnId}\n${type}\n${kept}`).slice(0, 32);
  const before = fs.existsSync(file) ? readTranscriptTail(file, REPEAT_WINDOW_BYTES) : '';
  if (before.includes(`"uuid":"${uuid}"`)) return 'kept before';
  const content = type === 'user' ? kept : [{ type: 'text', text: kept }];
  const timestamp = new Date().toISOString();
  const line = JSON.stringify({ type, uuid, timestamp, cwd: folder, message: { content } });
  // A hook that was stopped while it wrote leaves a line without its end.
  const lead = before === '' || before.endsWith('\n') ? '' : '\n';
  fs.mkdirSync(path.dirname(file), PRIVATE_DIR);
  fs.appendFileSync(file, `${lead}${line}\n`, { mode: 0o600 });
  return kept === clean ? 'kept' : `kept, cut to its first ${MAX_MESSAGE_CHARS} characters`;
}
