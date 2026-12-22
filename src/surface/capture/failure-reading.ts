// What a PostToolUseFailure payload says, read with no store, so a hook with no store sends the
// same reading the local log keeps.
import { stripVTControlCharacters } from 'node:util';
import { redactSecretsStrict } from '../../base/util/secret-detect.js';
import { scrubForSharing } from './share-scrub.js';
import { failureHash } from '../../base/records/failure-repeats.js';
import { truncateCodePointSafe } from '../../base/util/code-point-cut.js';
import { type JsonValue, isJsonObjectLiteral, isJsonString } from '../../base/util/json.js';
import type { CaptureErrorOutcome, RoutineRule } from '../../base/ports/store/rejections.js';

const COMMAND_HEAD_WORDS = 2;

/**
 * What {@link lessonFromFailure} read from a payload; `detail` is the finer failure-log key
 * (untruncated, command head).
 */
export type FailureReading =
  | { text: string; detail: string }
  | { skip: 'skipped-routine'; rule: RoutineRule; text: string; detail: string }
  | { skip: 'skipped-interrupt' | 'skipped-invalid'; text: null; detail: null };

/** The PostToolUseFailure payload fields this module reads. */
interface ToolFailurePayload {
  session_id?: JsonValue;
  tool_name?: JsonValue;
  error?: JsonValue;
  is_interrupt?: JsonValue;
  tool_input?: JsonValue;
}

/** The longest lesson text a reading gives, so a check of a sent one imports it instead of
 * copying it. */
export const FAILURE_TEXT_MAX_CHARS = 200;

/** Room for the first error line of a long text: all it needs, or a test's name when the error's
 * message comes later. */
const HEAD_CHARS = 110;
const HEAD_CHARS_BEFORE_MESSAGE = 70;

/** The user, a permission prompt or a hook said no: routine, not a lesson. */
const DECLINED = new RegExp(
  String.raw`user (?:doesn't|does not) want|denied by (?:the )?user|user (?:rejected|declined|denied)|` +
    String.raw`permission to use|was blocked by (?:a )?hook`,
  'i',
);

/** The OS or a remote host refused access (EACCES, SSH publickey): routine too, but nobody
 * declined anything. */
const OS_PERMISSION = /permission denied/i;

/** Leading `cd` or `pushd` steps say where a command ran, not what it ran. */
const LEADING_CD = /^\s*(?:(?:cd|pushd)\b[^;&|]*(?:&&|\|\||;)\s*)+/;

/** Ruler lines fill a short note and say nothing. */
const RULER = /([=_~^!*#⎯─-])\1{3,}/g;

const EXIT_CODE = /^\s*(Exit code \d+)/;

/** Words that say something went wrong, not as part of a path or a file name. */
const NAMES_ERROR = new RegExp(
  String.raw`(?<![\w/\\-])(?:\w*(?:error|exception)s?|errors?\(s\)|fatal|panic(?:ked)?|fail(?:s|ed|ure|ures)?|` +
    String.raw`cannot|can't|could not|unable|unexpected|unknown|unrecognized|invalid|illegal|missing|denied|` +
    String.raw`refused|rejected|conflicts?|not found|not defined|not used|no such|` +
    String.raw`not recognized|not a (?:git|directory|valid)|undefined|` +
    String.raw`no module named|does not exist|already exists|abort(?:ed)?|terminated|killed|` +
    String.raw`segmentation fault|timed out|limit reached|hit your [\w ]{0,40}limit|traceback|usage:|` +
    String.raw`must (?:be|provide|specify)|(?:is|are) required)` +
    String.raw`(?![\w/\\-]|\.\w)|\bERR!|\bHTTP [45]\d\d\b|✖|×|\bno [\w ]{0,30}store at\b`,
  'i',
);

/** An error with its message, such as `ValueError: bad shape` or `error TS2322: Type`. */
const ERROR_MESSAGE =
  /(?<![\w/\\-])(?:\w*(?:error|exception)|fatal|panic)(?: ?\[[\w ]+\]| [A-Z]+\d+)?: +\S|\bpanicked at\b/i;

/** The line of a Python exception whose class name has no `Error`, such as `zipfile.BadZipFile: x`. */
const PYTHON_RAISED = /^(?:[A-Za-z_]\w*\.)+[A-Z]\w*: +\S/;

/** A count of nothing, removed before a line is read. */
const ZERO_COUNT =
  /\b(?:0|no) (?:errors?(?:\(s\))?|failures?|failed|fails?)(?!\w)|\b(?:errors?|failures?|failed|fails?) ?[=:] ?0\b/gi;

/** PowerShell's echo of the command, which it prints under the message. */
const ECHO_LINE = /^\s*(?:\+|At .*\bchar:\d+)/;

/** Abort, kill and segmentation fault: an error even when no line says so. */
const CRASH_EXIT = / (?:134|137|139)$/;

const STACK_FRAME = /^\s*at .*:\d+/;

const NO_MATCH = /\bno (?:matches|files|results) found\b/i;

/** Shell commands whose exit code 1 means "nothing found" or "differs", not an error. */
const QUIET_EXIT_1 = /^\s*(?:grep|rg|egrep|fgrep|find|test|\[|diff|cmp|git diff|git grep)\b/;

// Claude Code's tool names, then the Copilot CLI's and VS Code's;
// tests/capture/copilot-failure-reading.test.ts cites where each comes from.
const SEARCH_TOOLS: ReadonlySet<string> = new Set([
  'Grep',
  'Glob',
  'grep',
  'glob',
  'rg',
  'grep_search',
  'file_search',
  'semantic_search',
]);
const SHELL_TOOLS: ReadonlySet<string> = new Set([
  'Bash',
  'PowerShell',
  'bash',
  'powershell',
  'run_in_terminal',
]);

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
const mask = (text: string): string => redactSecretsStrict(oneLine(text));

/** Rulers and colour codes fill a short note. Redacted on both sides of the colour strip: a mark
 * inside a secret hides it from the first pass, and a cut ruler hides a key block. */
const plainOutput = (error: string): string =>
  redactSecretsStrict(stripVTControlCharacters(redactSecretsStrict(error))).replace(
    RULER,
    '$1$1$1',
  );

/** What a failed shell command printed: `all` starts at the first line that names an error, `cause`
 * at the first error message after it, or else at the last line that names an error. */
interface ErrorLines {
  all: string;
  cause: string;
  headChars: number;
}

/** Null when no line names an error and the exit code is no crash. */
function errorLines(output: string, exit: RegExpExecArray): ErrorLines | null {
  const lines = output
    .slice(exit[0].length)
    .split(/\r?\n|\r/)
    .filter((line) => line.trim() !== '');
  const named = lines.map(
    (line) =>
      PYTHON_RAISED.test(line) ||
      (NAMES_ERROR.test(line.replace(ZERO_COUNT, '')) && !STACK_FRAME.test(line)),
  );
  if (!named.includes(true)) {
    if (!CRASH_EXIT.test(exit[1]) || lines.length === 0) return null;
    named[lines.length - 1] = true;
  }
  const message = lines.findIndex(
    (line, i) =>
      PYTHON_RAISED.test(line) || (named[i] && ERROR_MESSAGE.test(line) && !ECHO_LINE.test(line)),
  );
  let first = named.indexOf(true);
  const messageLater = message > first;
  while (first > 0 && ECHO_LINE.test(lines[first])) first--;
  return {
    all: `${exit[1]} ${lines.slice(first).join(' ')}`,
    cause: lines.slice(messageLater ? message : named.lastIndexOf(true)).join(' '),
    headChars: messageLater ? HEAD_CHARS_BEFORE_MESSAGE : HEAD_CHARS,
  };
}

/** Cuts the middle of a long text, so its start and its cause both stay. The cause gives a length
 * only, so every kept character comes from the masked text. */
function keepStartAndCause(text: string, cause: string, headChars: number): string {
  const causeStart = text.length - cause.length;
  if (text.length <= FAILURE_TEXT_MAX_CHARS || causeStart <= headChars) {
    return truncateCodePointSafe(text, FAILURE_TEXT_MAX_CHARS);
  }
  const head = `${truncateCodePointSafe(text, headChars)} ... `;
  const room = FAILURE_TEXT_MAX_CHARS - head.length;
  const tail = text.slice(Math.min(causeStart, text.length - room)).replace(/^[\udc00-\udfff]/, '');
  return head + truncateCodePointSafe(tail, room);
}

/** A non-blank string field of the payload, or null. */
export function payloadString(payload: JsonValue, key: 'session_id' | 'tool_name'): string | null {
  if (!isJsonObjectLiteral(payload)) return null;
  const value = payload[key];
  return isJsonString(value) && value.trim() !== '' ? value : null;
}

/**
 * The memory text for a failure payload, or why it is not stored; a routine skip keeps its text
 * for the log. `scrub` runs before the cap, as a mask can be longer than what it hides. Pure. */
export function lessonFromFailure(
  payload: JsonValue,
  scrub: (text: string) => string = (text) => text,
): FailureReading {
  if (!isJsonObjectLiteral(payload)) return { skip: 'skipped-invalid', text: null, detail: null };
  // SAFETY: isJsonObjectLiteral narrowed payload to a plain JSON object; the fields read are all
  // optional.
  const p = payload as ToolFailurePayload;
  if (p.is_interrupt === true) return { skip: 'skipped-interrupt', text: null, detail: null };
  if (!isJsonString(p.error) || p.error.trim().length < 12) {
    return { skip: 'skipped-invalid', text: null, detail: null };
  }
  const tool = isJsonString(p.tool_name) ? p.tool_name : 'tool';
  const error = mask(p.error);
  const output = SHELL_TOOLS.has(tool) ? plainOutput(p.error) : '';
  const exit = EXIT_CODE.exec(output);
  const named = exit === null ? null : errorLines(output, exit);
  const shown = named === null ? error : mask(named.all);
  const whole = scrub(`${tool}: ${named === null ? error : mask(output)}`);
  const text =
    named === null || whole.length <= FAILURE_TEXT_MAX_CHARS
      ? truncateCodePointSafe(whole, FAILURE_TEXT_MAX_CHARS)
      : keepStartAndCause(scrub(`${tool}: ${shown}`), scrub(mask(named.cause)), named.headChars);
  const command =
    isJsonObjectLiteral(p.tool_input) && isJsonString(p.tool_input['command'])
      ? p.tool_input['command'].replace(LEADING_CD, '')
      : '';
  const head = command.trim().split(/\s+/).slice(0, COMMAND_HEAD_WORDS).join(' ');
  const detail = `${tool}${head ? ` ${head}` : ''}: ${shown}`;
  const routine = (rule: RoutineRule): FailureReading => ({
    skip: 'skipped-routine',
    rule,
    text,
    detail,
  });
  if (DECLINED.test(error)) return routine('declined');
  if (OS_PERMISSION.test(error)) return routine('os-permission');
  if (NO_MATCH.test(error)) return routine('no-match');
  if (SEARCH_TOOLS.has(tool)) return routine('search-tool');
  if (SHELL_TOOLS.has(tool) && QUIET_EXIT_1.test(command) && /exit code 1\b/i.test(error)) {
    return routine('quiet-exit');
  }
  // No line names an error: nothing found or differs. An older server knows this rule name.
  if (exit !== null && named === null) return routine('quiet-exit');
  return { text, detail };
}

/**
 * A failure as it may leave the machine: the capped lesson text and the detail's hash, never the
 * untruncated detail.
 */
export interface FailureReport {
  /** The payload's tool name; null when it named none. */
  tool: string | null;
  /** Scrubbed for sharing, then cut to at most FAILURE_TEXT_MAX_CHARS; null when the payload had
   * no readable error. */
  text: string | null;
  /** Why it is not stored; null for a lesson. */
  skip: Exclude<CaptureErrorOutcome, 'stored' | 'duplicate' | 'skipped-scope'> | null;
  rule: RoutineRule | null;
  /** What the local failure log stores as `detail_hash` for the same payload. */
  detail_hash: string | null;
}

/** {@link lessonFromFailure} plus the detail's hash, for a writer whose store is elsewhere.
 * Pure. */
export function failureReport(payload: JsonValue): FailureReport {
  const reading = lessonFromFailure(payload, scrubForSharing);
  return {
    tool: payloadString(payload, 'tool_name'),
    text: reading.text,
    skip: 'skip' in reading ? reading.skip : null,
    rule: 'rule' in reading ? reading.rule : null,
    detail_hash: reading.detail === null ? null : failureHash(reading.detail),
  };
}
