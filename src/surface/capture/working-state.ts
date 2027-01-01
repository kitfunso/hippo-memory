// A session's working state read from its transcript tail, with no store in the imports, so a hook
// with no store can derive it.
import * as fs from 'node:fs';
import { isObjectLike, isStringValue } from '../../base/session/capture-contract.js';
import { errorFields, errorMessage, type LineLog } from '../../base/util/log.js';
import { tryParseJson } from '../../base/util/json.js';
import {
  workingStateOf,
  workingSummary,
  type WorkingState,
} from '../../base/session/working-state.js';
import { PRE_COMPACT_TAIL_BYTES, readTranscriptTail } from '../../infra/transcript-tail.js';
import {
  codexTurn,
  collectSessionTurns,
  humanUserText,
  queuedPromptAsUserLine,
  sessionTail,
  type SessionTurn,
  type TranscriptReadOptions,
} from './transcript.js';
import { copilotTurn } from './copilot-transcript.js';

type LineFlags = Parameters<typeof humanUserText>[0];
type LineMessage = Parameters<typeof humanUserText>[1];

// "Yes, go ahead" answers the agent; the task is the turn before it.
const GO_AHEAD = new RegExp(
  String.raw`^(?:(?:y|yes|yeah|yep|ok(?:ay)?|sure|thanks?|thank you|great|perfect|nice|cool|lgtm|looks good|` +
    String.raw`sounds good|please|go(?: ahead| on| for it)?|continue|proceed|carry on|keep going|do it|do that|` +
    String.raw`commit(?: it)?|push(?: it)?|merge(?: it)?|ship it|and|then|now)\b[\s,.!]*)+$`,
  'i',
);

/**
 * Newest main-agent `role` turn in a JSONL tail, from a Claude Code, Copilot or Codex transcript;
 * `textOf` reads a Claude Code line, '' when it has no text, and `skip` passes a text over.
 */
function lastTurnText(
  jsonl: string,
  role: 'user' | 'assistant',
  textOf: (entry: LineFlags, message: LineMessage) => string,
  skip: (text: string) => boolean = () => false,
): string {
  const lines = jsonl.split('\n').filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    // The tail read can start mid-line; a torn fragment parses to nothing.
    const parsed: unknown = tryParseJson(lines[i]);
    if (!isObjectLike(parsed)) continue;
    if (!('type' in parsed)) continue;
    const entry = queuedPromptAsUserLine(parsed);
    const other = copilotTurn(entry) ?? codexTurn(entry);
    if (other?.role === role && !skip(other.text)) return other.text;
    if (entry.type !== role) continue;
    // An isMeta line holds an earlier compact summary and an isSidechain one is a sub-agent turn;
    // neither is this session's own.
    if (
      ('isMeta' in entry && entry.isMeta === true) ||
      ('isSidechain' in entry && entry.isSidechain === true)
    ) {
      continue;
    }
    const message = 'message' in entry && isObjectLike(entry.message) ? entry.message : undefined;
    if (!message) continue;
    const text = textOf(entry, message);
    if (text && !skip(text)) return text;
  }
  return '';
}

/** The last text block of an assistant message, skipping thinking and tool_use blocks. */
function lastTextBlock(_entry: LineFlags, message: LineMessage): string {
  const content = message.content;
  if (!Array.isArray(content)) return '';
  for (let j = content.length - 1; j >= 0; j--) {
    const block = content[j];
    if (!isObjectLike(block)) continue;
    const blockText =
      'type' in block && block.type === 'text' && 'text' in block ? block.text : undefined;
    if (isStringValue(blockText) && blockText.trim()) return blockText.trim();
  }
  return '';
}

/** What the person typed, oldest first. */
export function typedMessages(turns: readonly SessionTurn[]): string[] {
  return turns.filter((t) => t.role === 'user').map((t) => t.text);
}

/** Every typed message, since the first one can be far back, and the newest replies. */
function summaryOf(turns: readonly SessionTurn[]): string {
  return workingSummary(typedMessages(turns), sessionTail(turns).assistants);
}

/** The working state of a session read as turns, for a whole chat and for a host whose lines
 * `lastTurnText` does not know; null with no turns. */
export function turnsWorkingState(turns: readonly SessionTurn[]): WorkingState | null {
  const lastOf = (role: SessionTurn['role'], skip = (_text: string): boolean => false): string =>
    turns.filter((t) => t.role === role && !skip(t.text)).at(-1)?.text ?? '';
  return workingStateOf({
    rawTask: lastOf('user', (text) => GO_AHEAD.test(text)) || lastOf('user'),
    rawSummary: summaryOf(turns),
    rawNextStep: lastOf('assistant'),
  });
}

/**
 * A session's task, summary and next step from its transcript tail, secrets scrubbed and capped,
 * '' where none; null with a logged reason when nothing is derivable. */
export function transcriptWorkingState(
  transcriptPath: string,
  log: LineLog,
  opts: TranscriptReadOptions = {},
): WorkingState | null {
  let tail = '';
  let rawTask = '';
  let rawNextStep = '';
  const typed = (entry: LineFlags, message: LineMessage): string =>
    humanUserText(entry, message, opts);
  try {
    // Compaction fires when a big tool_result lands, so the last human and assistant turns can sit
    // megabytes back: grow the window a bounded number of times until both turns are in it.
    const size = fs.statSync(transcriptPath).size;
    for (const cap of [
      PRE_COMPACT_TAIL_BYTES,
      PRE_COMPACT_TAIL_BYTES * 4,
      PRE_COMPACT_TAIL_BYTES * 16,
    ]) {
      if (cap > PRE_COMPACT_TAIL_BYTES) {
        log(
          `tail window grown to ${cap} bytes (last ${rawTask ? 'assistant' : 'user'} turn is further back)`,
        );
      }
      tail = readTranscriptTail(transcriptPath, cap);
      rawTask = lastTurnText(tail, 'user', typed, (text) => GO_AHEAD.test(text));
      rawNextStep = lastTurnText(tail, 'assistant', lastTextBlock);
      if ((rawTask && rawNextStep) || size <= cap) break;
    }
    rawTask ||= lastTurnText(tail, 'user', typed);
  } catch (err) {
    log(`skip: could not read transcript tail: ${errorMessage(err)}`, { fields: errorFields(err) });
    return null;
  }

  const state = workingStateOf({
    rawTask,
    rawSummary: summaryOf(collectSessionTurns(tail, undefined, opts)),
    rawNextStep,
  });
  if (state === null) log('skip: empty summary');
  return state;
}
