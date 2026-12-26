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

/** The start that a long shell failure keeps; the rest is room for the line that names its error. */
const START_CHARS = 110;

/** An error with its message, such as `ValueError: bad shape` or `error TS2322: Type`. */
const ERROR_MESSAGE = new RegExp(
  String.raw`(?<![\w/\\-])(?:\w*(?:[Ee]rror|ERROR|[Ee]xception)|[Ff]atal|FATAL|panic)` +
    String.raw`(?: ?\[[\w ]+\]| [A-Z]+\d+)?: +\S|\bpanicked at\b|^(?:[A-Za-z_]\w*\.)+[A-Z]\w*: +\S`,
);

/** Words that say something went wrong, not as part of a path or a name. */
const NAMES_ERROR = new RegExp(
  String.raw`(?<![\w/\\-])(?:\w*(?:error|exception)s?|fatal|fail(?:ed|ure|ures)?|cannot|can't|could not|` +
    String.raw`unable to|no such|no module named|not found|not recognized|not a valid|denied|refused|` +
    String.raw`invalid|unexpected|undefined|missing|timed out|conflict|panic(?=: )|panicked at)` +
    String.raw`(?![\w/\\-]|\.\w)`,
  'i',
);

/** Lines that hold such a word and say nothing: stack frames, echoed code, a count of failures, and
 * the closing lines of npm, git, go, cargo and of a tool that reports an exit code. */
const SAYS_NOTHING = new RegExp(
  String.raw`^\s*at .*:\d+|^\s*\+ |^\s*\d+ *\||\b\d+ (?:previous )?(?:fail|error|problem)|` +
    String.raw`complete log of this run|failed to push some refs|some errors were emitted while|` +
    String.raw`to rerun pass|^FAIL(?:\s+\S+\s+[\d.]+s)?\s*$|` +
    String.raw`exit (?:code|status)\b|^(?:mingw32-|g)?make(?:\.exe)?(?:\[\d+\])?: \*\*\*`,
  'i',
);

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
const SHELL_TOOLS: ReadonlySet<string> = new Set(['Bash', 'bash', 'powershell', 'run_in_terminal']);

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** `whole` cut to the cap. When that start of a shell call names no error, it gives up its end for
 * the last later line that does, as the call failed at its last command. Every character comes from
 * `whole`, which is masked, so a line that a mask changed is not found and the start stays. */
function cutFailure(whole: string, output: string): string {
  const start = truncateCodePointSafe(whole, FAILURE_TEXT_MAX_CHARS);
  if (start === whole || NAMES_ERROR.test(start) || !/^\s*exit code \d/i.test(output)) return start;
  const lines = output
    .split(/[\r\n]+/)
    .filter((l) => !SAYS_NOTHING.test(l))
    .reverse();
  const line = lines.find((l) => ERROR_MESSAGE.test(l)) ?? lines.find((l) => NAMES_ERROR.test(l));
  const at = line === undefined ? -1 : whole.lastIndexOf(oneLine(line));
  // The cut can split the first error word, so a line the start does not hold whole may still be picked.
  if (line === undefined || at < START_CHARS || at + oneLine(line).length <= start.length) {
    return start;
  }
  const head = `${truncateCodePointSafe(whole, START_CHARS)} ... `;
  return head + truncateCodePointSafe(whole.slice(at), FAILURE_TEXT_MAX_CHARS - head.length);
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
  const text = cutFailure(scrub(`${tool}: ${error}`), p.error);
  const command =
    isJsonObjectLiteral(p.tool_input) && isJsonString(p.tool_input['command'])
      ? p.tool_input['command'].replace(LEADING_CD, '')
      : '';
  const head = command.trim().split(/\s+/).slice(0, COMMAND_HEAD_WORDS).join(' ');
  const detail = `${tool}${head ? ` ${head}` : ''}: ${error}`;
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
