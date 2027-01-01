/** Leveled stderr logger. `HIPPO_LOG` picks the threshold (error, warn, info, debug); unset or
 * unknown means warn (a server also writes its request trail). `HIPPO_LOG_FORMAT=json` writes JSON lines. */

import { envLogJson, envLogLevel } from './env.js';
import { MAX_SHORT_FIELD_LEN } from './limits.js';
import { currentRequestId } from './request-scope.js';
import { redactSecretsStrict } from './secret-detect.js';

export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

/**
 * Extra key=value pairs appended to the line. `ts` and, inside a request, `requestId` are added to
 * every line written.
 */
export interface LogFields {
  ts?: string;
  requestId?: string;
  [key: string]: string | number | boolean | undefined;
}

const RANK = { error: 0, warn: 1, info: 2, debug: 3 } as const satisfies Record<LogLevel, number>;

function isLogLevel(value: string): value is LogLevel {
  return Object.hasOwn(RANK, value);
}

/** The active threshold, read on every call so a test or a long-lived server can change it
 * without a restart. */
function logThreshold(): LogLevel {
  const raw = envLogLevel();
  return isLogLevel(raw) ? raw : 'warn';
}

export function isLevelEnabled(level: LogLevel): boolean {
  return RANK[level] <= RANK[logThreshold()];
}

// Not truncateWithEllipsis: every command loads this file, and its start may not grow by a module.
const cut = (text: string, max = MAX_SHORT_FIELD_LEN): string =>
  text.length > max
    ? // A cut inside a surrogate pair would leave half a character.
      `${text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')}...`
    : text;

/** Caller text for a log line, a reply or a printed name: one line with no control character, cut
 * to MAX_SHORT_FIELD_LEN. */
export function plainLine(text: string): string {
  return cut(sanitizeLogMessage(text.replace(/[\r\n\u2028\u2029]+|\t/g, ' ')));
}

// A value with a space, quote or `=` is quoted, so a reader of the line can tell where it ends and
// the next key starts.
const fieldValue = (value: string): string =>
  /[\s"=]/.test(value) ? JSON.stringify(value) : value;

/** One line to a hook's own log file; `fields` carries a caught error's errorFields. */
export type LineLog = (line: string, opts?: { readonly fields?: LogFields }) => void;

/** ` key=value` for each defined field, for a line a side file writes itself. */
export function formatFields(fields: LogFields = {}): string {
  return Object.entries(fields)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => ` ${k}=${fieldValue(plainLine(String(v)))}`)
    .join('');
}

/** Log-forgery guard: strip control chars (U+0000-U+001F, DEL, U+0080-U+009F; newlines and NEL
 * above all) and the line ends U+2028 and U+2029, so a crafted value cannot inject fake `[hippo]`
 * lines or terminal escapes. The one shared guard for every log line and printed name that
 * interpolates payload values. */
export function sanitizeLogMessage(message: string): string {
  // eslint-disable-next-line no-control-regex
  return message.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '');
}

/** Same `[hippo] ` prefix the existing stderr lines use, so default-level output reads as
 * before. */
export function formatLogLine(level: LogLevel, message: string, fields: LogFields = {}): string {
  const extras = formatFields(fields);
  return `[hippo] ${level}: ${plainLine(message)}${extras}`;
}

// JSON escaping keeps a line break on the one line, so a stack keeps its own.
const jsonText = (text: string): string => cut(text.replace(/(?![\t\n\r])\p{Cc}/gu, ''));

/** One JSON object per line for a log collector. */
export function formatLogJson(level: LogLevel, message: string, fields: LogFields = {}): string {
  const { ts, ...rest } = fields;
  const values = Object.entries(rest).map(([k, v]) => [k, v === String(v) ? jsonText(v) : v]);
  const line = JSON.stringify({ ts, level, msg: jsonText(message), ...Object.fromEntries(values) });
  // JSON leaves these two line ends as they are, and a log reader may split a line at them.
  return line.replaceAll('\u2028', String.raw`\u2028`).replaceAll('\u2029', String.raw`\u2029`);
}

function write(level: LogLevel, message: string, fields?: LogFields): void {
  if (isLevelEnabled(level)) emit(level, message, fields);
}

function emit(level: LogLevel, message: string, fields?: LogFields): void {
  // The request id is ambient, so a line logged deep in a library call still names the request it
  // ran for.
  const stamped: LogFields = {
    ts: new Date().toISOString(),
    requestId: currentRequestId(),
    ...fields,
  };
  const format = envLogJson() ? formatLogJson : formatLogLine;
  process.stderr.write(`${format(level, message, stamped)}\n`);
}

// No key follows the data: each names a table, column, errno or site. The cap guards a call site
// that puts a per-row value in its key, which would otherwise grow the set without bound.
const ONCE_KEY_CAP = 1_000;
const onceKeys = new Set<string>();
let onceCapReported = false;

/** 'new' records the key and 'seen' is a repeat. A full set forgets its least recently seen key
 * to take a new one, so a new failure class always logs at its level; the first eviction says so
 * at warn. */
function sightOnceKey(key: string): 'new' | 'seen' {
  if (onceKeys.has(key)) {
    // Re-inserting moves the key last in Set order, so Set order tracks least recently seen.
    onceKeys.delete(key);
    onceKeys.add(key);
    return 'seen';
  }
  if (onceKeys.size >= ONCE_KEY_CAP) {
    const oldest = onceKeys.values().next();
    if (!oldest.done) {
      onceKeys.delete(oldest.value);
      repeatCounts.delete(oldest.value);
    }
    if (!onceCapReported) {
      onceCapReported = true;
      write(
        'warn',
        `log: ${ONCE_KEY_CAP} once-only warnings were written; the least recently seen are now forgotten`,
      );
    }
  }
  onceKeys.add(key);
  return 'new';
}

/** Write `message` at `level` the first time `key` is seen in this process; later calls are
 * dropped. */
function once(key: string, level: LogLevel, message: string, fields?: LogFields): void {
  if (sightOnceKey(key) === 'new') write(level, message, fields);
}

/** Warn the first time `key` is seen in this process, then log at debug, so a repeating failure
 * stays findable without flooding stderr. */
function warnThenDebug(key: string, message: string, fields?: LogFields): void {
  write(sightOnceKey(key) === 'new' ? 'warn' : 'debug', message, fields);
}

const SAMPLE_EVERY = 100;
const repeatCounts = new Map<string, number>();

/** Warn the first time `key` is seen, then count repeats at debug and warn again with the
 * running count on every 100th, so a failure that keeps happening stays visible without flooding
 * stderr. */
function warnThenSample(key: string, message: string, fields?: LogFields): void {
  if (sightOnceKey(key) === 'new') {
    write('warn', message, fields);
    return;
  }
  // Counts only keys sightOnceKey recorded, and it drops a count with its key, so the map is
  // bounded by ONCE_KEY_CAP.
  const seen = (repeatCounts.get(key) ?? 0) + 1;
  repeatCounts.set(key, seen);
  if (seen % SAMPLE_EVERY === 0) {
    write('warn', `${message} (${seen} more since the first warning)`, fields);
  } else write('debug', message, fields);
}

const CAUSE_DEPTH = 5;

/** `class: message` for each link of an Error.cause chain, at most CAUSE_DEPTH deep, stopping at
 * a cycle. */
function causeChain(err: Error): string | undefined {
  const seen = new Set<unknown>([err]);
  const links: string[] = [];
  let next: unknown = err.cause;
  while (next !== undefined && links.length < CAUSE_DEPTH && !seen.has(next)) {
    seen.add(next);
    links.push(
      next instanceof Error
        ? `${next.constructor.name}: ${next.message}`
        : `NonError: ${String(next)}`,
    );
    next = next instanceof Error ? next.cause : undefined;
  }
  return links.length > 0 ? links.join(' <- ') : undefined;
}

const VALUE_PREVIEW_CHARS = 200;

/** A short, secret-redacted text of a thrown non-Error value. */
function valuePreview<E>(value: E): string {
  let text: string;
  try {
    text = value instanceof Object ? JSON.stringify(value) : String(value);
  } catch {
    // A throwing toString or a cyclic object has no text to show; the class name still logs.
    return '(unprintable)';
  }
  return cut(redactSecretsStrict(text ?? String(value)), VALUE_PREVIEW_CHARS);
}

function readFields(read: () => LogFields): LogFields {
  try {
    return read();
  } catch {
    return { errorClass: 'Unreadable' };
  }
}

/** The class name, stack and cause chain of a thrown value, as log fields; a non-Error throw has
 * no stack but a short preview of the value. Both texts repeat the message, so `scrub` runs over
 * them where the message is redacted. */
export function errorFields<E>(
  err: E,
  scrub: (text: string) => string = (text) => text,
): LogFields {
  return readFields(() => {
    if (!(err instanceof Error)) return { errorClass: 'NonError', value: scrub(valuePreview(err)) };
    const cause = causeChain(err);
    return {
      errorClass: err.constructor.name,
      stack: err.stack === undefined ? undefined : scrub(err.stack),
      cause: cause === undefined ? undefined : scrub(cause),
    };
  });
}

/** The class and errno name of a thrown value without its text, for a line that must not carry
 * caller data. */
export function errorClassFields<E>(err: E): LogFields {
  return readFields(() => {
    if (!(err instanceof Error)) return { errorClass: 'NonError' };
    const code = errorCode(err);
    return code === ''
      ? { errorClass: err.constructor.name }
      : { errorClass: err.constructor.name, errno: code };
  });
}

let requestTrailOn = false;

/** A server process calls this at start, so its per-request lines write by default. A set
 * `HIPPO_LOG` still decides, and CLI and hook processes never call it. */
export function enableRequestTrail(): void {
  requestTrailOn = true;
}

/** An info-level line of the server's request trail: written at info, and also at the default
 * threshold once the process has enabled the trail. */
function trail(message: string, fields?: LogFields): void {
  if (isLevelEnabled('info') || (requestTrailOn && !isLogLevel(envLogLevel()))) {
    emit('info', message, fields);
  }
}

export const log = {
  error: (message: string, fields?: LogFields): void => write('error', message, fields),
  warn: (message: string, fields?: LogFields): void => write('warn', message, fields),
  info: (message: string, fields?: LogFields): void => write('info', message, fields),
  debug: (message: string, fields?: LogFields): void => write('debug', message, fields),
  trail,
  once,
  warnThenDebug,
  warnThenSample,
} as const;

/** Message for a caught value of unknown shape. `cause` names the sanctioned unknown-input case
 * (error-cause enrichment). */
export function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** A failed fetch says only `fetch failed`, so this adds the reason that its cause holds. */
export function fetchErrorMessage<E>(err: E): string {
  const cause = err instanceof TypeError ? err.cause : undefined;
  const reason = cause instanceof Error ? cause.message || errorCode(cause) : '';
  return reason === '' ? errorMessage(err) : `${errorMessage(err)} (${reason})`;
}

/** The text of an error the caller's classifier named as expected, for its one debug line.
 * Nothing is wrong, so the line leaves the stack out; check-caught-error-logs accepts this at
 * debug level only. */
export function expectedErrorText<E>(err: E): string {
  return errorMessage(err);
}

/** One post-compact failure, told once to the hook's output (`say`) and once to the structured
 * log. */
export function reportCompactionFailure(
  say: (message: string) => void,
  step: string,
  reason: string,
  fields?: LogFields,
): void {
  say(`${step} failed: ${reason}`);
  log.error(`post-compact: ${step} failed: ${reason}`, fields);
}

/** The string `code` of a caught value (an errno name such as EACCES), or '' when it has none. */
export function errorCode(cause: unknown): string {
  return cause instanceof Error && 'code' in cause ? String(cause.code) : '';
}

/** Whether a write failed because its reader left: libuv reports a macOS race of the two as ECONNRESET. */
export function readerLeft(err: Error): boolean {
  return ['EPIPE', 'ECONNRESET', 'ERR_STREAM_DESTROYED'].includes(errorCode(err));
}
