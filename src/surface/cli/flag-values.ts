// Readers that turn parsed CLI flags into typed values, and the flag types they share.

import { knownOption } from '../../base/util/json.js';
import { resolveListLimit } from '../../base/util/limits.js';
import type { CallerState } from '../../api/callers.js';
import type { RankRecallEngine } from '../../api/recall/pipeline.js';
import type { HippoConfig } from '../../base/config/config.js';
import { fail } from './exit.js';
import { printError } from './output.js';

export function isBooleanFlag(value: string | boolean | string[] | undefined): value is boolean {
  return typeof value === 'boolean';
}

export function isStringFlag(value: string | boolean | string[] | undefined): value is string {
  return typeof value === 'string';
}

// All digits or NaN: parseInt reads "12abc" as 12 and " 12" as 12, which a count flag must refuse.
function parseWholeNumber(raw: string): number {
  return /^\d+$/.test(raw) ? Number(raw) : NaN;
}

export function parseLimitFlag(flags: CliFlags, name: string): number {
  return positiveIntFlag(flags, name) ?? Infinity;
}

export function parseCountFlag(flags: CliFlags, name: string): number {
  const value = flags[name];
  if (!value || value === true || Array.isArray(value)) return 0;
  const parsed = parseWholeNumber(String(value));
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : 0;
}

/** --budget as a non-negative integer, or `fallback` when absent; a bare or junk value exits. */
export function parseBudgetFlag<F extends number | undefined>(
  flags: CliFlags,
  fallback: F,
): number | F {
  const value = flags['budget'];
  if (value === undefined) return fallback;
  // A value-less flag and a junk value are different typos; the --hops guard already splits them.
  if (!isStringFlag(value)) {
    fail('--budget requires an integer value (e.g. --budget 1500).');
  }
  // Number(), like the --hops guard: parseInt('12abc') is 12, silently accepting what this message
  // rejects.
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    fail(`Invalid --budget: "${value}". Must be a non-negative integer.`);
  }
  return parsed;
}

export type CliFlags = Record<string, string | boolean | string[]>;

/** An unset variable in a script can leave an empty word after the command's arguments. */
export function spokenWords(words: readonly string[]): string[] {
  return words.filter((word) => word.trim() !== '');
}

// Whole-arg digits only: parseInt alone reads "1abc" as 1 and a mutating verb would hit the wrong
// row. Digits past 2^53 round to a neighboring id, so they are refused too.
export function parsePositiveId(idRaw: string | undefined, label: string): number {
  const s = String(idRaw ?? '').trim();
  const id = parseInt(s, 10);
  if (!/^\d+$/.test(s) || id <= 0 || !Number.isSafeInteger(id)) {
    fail(`Invalid ${label} id: "${idRaw}" (expected a positive integer).`);
  }
  return id;
}

export function parseListLimit(flags: CliFlags): number {
  const limitRaw = flags['limit'];
  const limit = resolveListLimit(
    limitRaw !== undefined ? parseWholeNumber(String(limitRaw)) : undefined,
  );
  if (limit === undefined) {
    fail(`Invalid --limit: "${limitRaw}". Must be a positive integer.`);
  }
  return limit;
}

/** A flag value, or the deferred error that rejects it. */
export interface ParsedFlag<T> {
  value?: T;
  fail?: () => never;
}

export function failLater(message: string): () => never {
  return () => {
    fail(message);
  };
}

/** The whole numbers a flag accepts; without a `max` that is every integer from `min`, which is
 * at least 1. */
export interface IntRange {
  readonly min: number;
  readonly max?: number;
  readonly example?: string;
}

/**
 * A whole-number flag within `range`: {} when absent, else the number or the refusal to raise. A
 * value-less flag is refused apart from a junk one, because Number(true) is 1 and would quietly run
 * a 1-hop expansion.
 */
export function intFlagInRange(
  flags: CliFlags,
  name: string,
  { min, max, example }: IntRange,
): ParsedFlag<number> {
  const raw = flags[name];
  if (raw === undefined) return {};
  const [noun, bounds] =
    max === undefined ? ['a positive integer', ''] : ['an integer', ` ${min}..${max}`];
  if (isBooleanFlag(raw)) {
    const hint = example === undefined ? '' : ` (e.g. --${name} ${example})`;
    return { fail: failLater(`--${name} requires ${noun} value${bounds}${hint}.`) };
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > (max ?? Infinity)) {
    return { fail: failLater(`Invalid --${name}: "${String(raw)}". Must be ${noun}${bounds}.`) };
  }
  return { value };
}

/** A whole number of 1 or more, undefined when absent; anything else exits. */
export function positiveIntFlag(flags: CliFlags, name: string): number | undefined {
  const { value, fail: refuse } = intFlagInRange(flags, name, { min: 1 });
  refuse?.();
  return value;
}

// A value-less flag is `true` and a repeated one is a string[]; only a string counts here.
export function stringFlag(flags: CliFlags, name: string): string | undefined {
  const v = flags[name];
  return isStringFlag(v) ? v : undefined;
}

// For a text the record can do without: a script's empty variable must not cost the record, so a
// blank value is left out with a warning. A flag with nothing after it exits.
export function nonEmptyStringFlag(flags: CliFlags, name: string): string | undefined {
  const typedEmpty = flags[name] === true && EMPTY_OCCURRENCES.get(flags)?.has(name) === true;
  const text = typedEmpty ? '' : stringFlagOrExit(flags, name);
  if (text === '') printError(`--${name} is empty, so it was left out.`);
  return text || undefined;
}

// A repeated flag is already a list; a single value is a comma-separated list.
export function stringListFlag(flags: CliFlags, name: string): string[] | undefined {
  const v = flags[name];
  if (Array.isArray(v)) return v;
  return isStringFlag(v)
    ? v
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
    : undefined;
}

// A repeated flag is a list and a single value a one-item list; unlike stringListFlag it never
// splits on commas.
export function repeatedFlag(flags: CliFlags, name: string): string[] {
  const v = flags[name];
  return Array.isArray(v) ? v : isStringFlag(v) ? [v] : [];
}

export function isOneOf<T extends string>(allowed: readonly T[], value: string): value is T {
  return knownOption(allowed, value) !== undefined;
}

// A junk value exits instead of becoming NaN, which would pass every `<` gate.
export function numberFlag(flags: CliFlags, name: string): number | undefined {
  const v = flags[name];
  if (!isStringFlag(v)) return undefined;
  const parsed = Number(v);
  if (v.trim() === '' || !Number.isFinite(parsed)) {
    fail(`Invalid --${name}: "${v}". Must be a number.`);
  }
  return parsed;
}

// Every fraction is a share or a balance, so a value past an end is a typo, not a stronger setting.
export function fractionFlag(flags: CliFlags, name: string): number | undefined {
  const value = numberFlag(flags, name);
  if (value !== undefined && (value < 0 || value > 1)) {
    fail(`Invalid --${name}: "${value}". Must be a number 0..1.`);
  }
  return value;
}

// Any truthy value counts, so a string value is true too.
export function boolFlag(flags: CliFlags, name: string): boolean {
  return Boolean(flags[name]);
}

const EMPTY_OCCURRENCES = new WeakMap<CliFlags, Set<string>>();
const BARE_OCCURRENCES = new WeakMap<CliFlags, Set<string>>();

/** A later value can overwrite a missing one, or leave it out of a list. */
export function markValuelessFlag(
  flags: CliFlags,
  name: string,
  occurrence: 'bare' | 'empty',
): void {
  const marks = occurrence === 'bare' ? BARE_OCCURRENCES : EMPTY_OCCURRENCES;
  let set = marks.get(flags);
  if (set === undefined) {
    set = new Set();
    marks.set(flags, set);
  }
  set.add(name);
}

/** True if the option was ever typed without a following value, even an empty one. */
export function flagWasBare(flags: CliFlags, name: string): boolean {
  return BARE_OCCURRENCES.get(flags)?.has(name) === true;
}

export function flagValueless(flags: CliFlags, name: string): boolean {
  return (
    flags[name] === true ||
    flagWasBare(flags, name) ||
    EMPTY_OCCURRENCES.get(flags)?.has(name) === true
  );
}

// Typed at all, bare or with a value.
export function hasFlag(flags: CliFlags, name: string): boolean {
  return flags[name] !== undefined;
}

/** For a verb that got no text, as `recall --no-verify` reads its one word as a flag. */
export const DASH_TEXT_HINT = 'Put -- before a text that starts with --.';

/** What the command table hands each verb's run(). */
export interface CommandContext {
  readonly hippoRoot: string;
  readonly tenantId: string;
  readonly args: string[];
  readonly flags: CliFlags;
  /** Unset in a hippo process, which runs one command, so its recall starts empty rings; a
   * caller that runs several commands in one process passes one set to each. */
  readonly callers?: CallerState;
}

export type EngineFlags = Pick<
  RankRecallEngine,
  'usePhysics' | 'physicsConfig' | 'mmr' | 'mmrLambda' | 'localBump'
>;

export function parseAsOfFlag(flags: CliFlags): string | undefined {
  const asOf = stringFlag(flags, 'as-of');
  return asOf === undefined ? undefined : dateTextOrExit('--as-of value', asOf, 'end');
}

/** --physics forces physics, --classic forces BM25+cosine, else physics unless the config turns
 * it off. */
export function engineFlags(flags: CliFlags, config: HippoConfig): EngineFlags {
  return {
    usePhysics:
      boolFlag(flags, 'physics') ||
      (!boolFlag(flags, 'classic') && config.physics.enabled !== false),
    physicsConfig: config.physics,
    mmr: !boolFlag(flags, 'no-mmr') && config.mmr.enabled,
    mmrLambda: fractionFlag(flags, 'mmr-lambda') ?? config.mmr.lambda,
    localBump: boolFlag(flags, 'equal-sources')
      ? 1.0
      : (numberFlag(flags, 'local-bump') ?? config.search.localBump),
  };
}

// parseArgs turns a value-less flag into `true`; refuse rather than silently stringifying it
// (String(true) === 'true'), mirroring handleHandoff's guard.
export function stringFlagOrExit(flags: CliFlags, key: string): string | undefined {
  const v = flags[key];
  if (v === undefined) return undefined;
  if (v === true || v === false || Array.isArray(v)) fail(`--${key} requires a value`);
  return v.trim();
}

const MONTH_NAME = /jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec/i;

/** False for a day no calendar has, such as 30 February, which JavaScript reads as 2 March in every
 * spelling it takes. `ms` is what it read: a real 29th, 30th or 31st is at most a day from its UTC
 * day, whatever the time zones. */
function typedDateExists(text: string, ms: number): boolean {
  const typed = text.replace(/\d+:\d+(:\d+(\.\d+)?)?/g, ' ').match(/\d+/g) ?? [];
  // In 1/5/30 and Jan 5 30 the last number is the year; in 96-01-05 it is the day.
  const parts = typed.length + (MONTH_NAME.test(text) ? 1 : 0);
  const shortYear = parts === 3 && !typed.some((n) => n.length > 2) && Number(typed[0]) < 32;
  const numbers = shortYear ? typed.slice(0, -1) : typed;
  const near = [-1, 0, 1].map((days) => {
    const day = new Date(ms);
    day.setUTCDate(day.getUTCDate() + days);
    return day.getUTCDate();
  });
  return numbers.map(Number).every((n) => n < 29 || n > 31 || near.includes(n));
}

/** A date flag in epoch ms, NaN when it is no date or its day does not exist. JavaScript reads a date
 * without a time as a UTC day, which starts hours after the person's own day east of UTC. */
export function dateFlagMs(typed: string): number {
  const text = typed.trim();
  const dayOnly = /^\d{4}(-\d{2}){0,2}$/.test(text);
  const ms = new Date(dayOnly ? `${text}T00:00` : text).getTime();
  return typedDateExists(text, ms) ? ms : NaN;
}

/** The last millisecond of the day `ms` starts, read off the next day: 23:59 comes twice on a day
 * whose clocks go back at midnight, and never on one whose clocks go forward an hour before it. */
function dayEndMs(ms: number): number {
  const next = new Date(ms);
  next.setHours(12);
  next.setDate(next.getDate() + 1);
  return next.setHours(0, 0, 0, 0) - 1;
}

/** The UTC text of a typed date, a plain day being the person's own; `what` names it to the person
 * when it is no date and the command exits. */
export function dateTextOrExit(what: string, text: string, dayAs: 'start' | 'end'): string {
  const ms = dateFlagMs(text);
  if (Number.isNaN(ms)) {
    fail(
      `Error: ${what} "${text}" is not a valid ISO date (e.g. 2026-04-22 or 2026-04-22T12:00:00Z).`,
    );
  }
  // A time, a zone of its own or no day at all makes it a moment and not a day of the reader's.
  const moment =
    /:|^(\d{4}([-/]\d\d?)?|[a-z]+ \d{4})$|(z|gmt|utc|[ecmp][sd]t)([+-]\d+)?$|\+\d{4}$/i.test(
      text.trim(),
    );
  const wholeDay = dayAs === 'end' && !moment;
  return new Date(wholeDay ? dayEndMs(ms) : ms).toISOString();
}

/** An import's --since in epoch ms; a date that does not exist or is still to come exits. */
export function sinceMsFlag(flags: CliFlags): number | undefined {
  const since = stringFlagOrExit(flags, 'since');
  if (since === undefined) return undefined;
  const ms = dateFlagMs(since);
  if (!Number.isFinite(ms)) {
    fail(
      `Invalid --since: ${since} (expected an ISO timestamp like 2026-04-22 or 2026-04-22T12:00:00Z).`,
    );
  }
  if (ms > Date.now()) fail(`Invalid --since: ${since} is in the future.`);
  return ms;
}
