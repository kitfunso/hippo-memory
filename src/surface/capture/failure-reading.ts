// What a PostToolUseFailure payload says, read with no store, so a hook with no store sends the
// same reading the local log keeps.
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

const EXIT_CODE = /^\s*(Exit code \d+)/;

/** A line that says what went wrong; a count of zero errors or failures does not. */
const NAMES_ERROR = new RegExp(
  String.raw`\b(?:[A-Z]\w*)?(?:Error|Exception)\b\s*[:(\[]|^\s*[\w.]*(?:Error|Exception)\s*$|` +
    String.raw`(?:^|[\s:\]])(?:error|fatal|panic)\b\s*(?:[:\[]|TS\d)|\bfound [1-9]\d* errors?\b|` +
    String.raw`^\s*(?:(?:FAIL(?:ED)?\b|ERR!|npm ERR!)(?!\s*[=:]\s*0\b)|✖|×|Aborted\b|Terminated\b)|` +
    String.raw`command not found|no such file|not recognized as|\b(?:cannot|could not|can't|unable to|failed to)\b|` +
    String.raw`does not exist|not found\b|invalid \w+|unknown (?:option|argument|command|revision|field)|` +
    String.raw`\bno\b[^.]{0,40}\bstore at\b|usage:|refused|timed out|must be `,
  'i',
);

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

/** The exit code, then the last line that names an error and what follows it; null when no line
 * does. The end of a compound command's output holds the error, its start a listing. */
function fromErrorLine(output: string, exit: RegExpExecArray): string | null {
  const lines = output.slice(exit[0].length).split(/\r?\n|\r/);
  const at = lines.reduce(
    (last, line, i) => (NAMES_ERROR.test(line) && !STACK_FRAME.test(line) ? i : last),
    -1,
  );
  return at === -1 ? null : `${exit[1]} ${lines.slice(at).join(' ')}`;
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
  const error = redactSecretsStrict(oneLine(p.error));
  // Redacted before the lines are cut, so no secret loses the part that marks it as one.
  const output = SHELL_TOOLS.has(tool) ? redactSecretsStrict(p.error) : '';
  const exit = EXIT_CODE.exec(output);
  const named = exit === null ? null : fromErrorLine(output, exit);
  const shown = named === null ? error : redactSecretsStrict(oneLine(named));
  const text = truncateCodePointSafe(scrub(`${tool}: ${shown}`), FAILURE_TEXT_MAX_CHARS);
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
