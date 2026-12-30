// Leaf module: how one config.json value is checked and how a bad one is reported, in one wording.
import {
  isJsonBoolean,
  isJsonNumber,
  isJsonObject,
  isJsonString,
  knownOption,
  type JsonObject,
  type JsonValue,
} from '../util/json.js';
import { BASIS_POINTS } from '../util/limits.js';
import { log } from '../util/log.js';

type Guard<T extends JsonValue | undefined> = (value: JsonValue | undefined) => value is T;

/** Reads the value found at `path` of config.json; a bad one warns once and reads as its
 * fallback. */
export interface Reader<T> {
  (raw: JsonValue | undefined, path: string): T;
  /** A block's fields in `raw` that hippo never uses, such as a misspelt one. */
  readonly unused?: (raw: JsonObject) => string[];
}

/** Reads one named field of a block. */
export type FieldReader = <F>(field: string, reader: Reader<F>) => F;

function reject({
  path,
  expect,
  got,
  using,
}: {
  readonly path: string;
  readonly expect: string;
  readonly got: JsonValue;
  readonly using: string;
}): void {
  log.warn(
    `config.json's "${path}" must be ${expect} (got ${JSON.stringify(got)}) - using ${using}.`,
  );
}

/** `absent` is what a missing value reads as, when that differs from the fallback a bad one
 * gets. */
export function check<T extends JsonValue | undefined>(
  expect: string,
  ok: Guard<T>,
  fallback: T,
  absent: T = fallback,
): Reader<T> {
  return (raw, path) => {
    if (raw === undefined) return absent;
    if (ok(raw)) return raw;
    reject({
      path,
      expect,
      got: raw,
      using: fallback === undefined ? 'nothing' : JSON.stringify(fallback),
    });
    return fallback;
  };
}

/** A block of named fields over `fallback`: fields the block does not read pass through as
 * written, and a file key read into a field of another name does not. */
export function block<T extends object>(
  expect: string,
  fallback: T,
  fields: (read: FieldReader) => T,
  /** What a value that is no object reads as. */
  malformed: T = fallback,
): Reader<T> {
  const readBlock: Reader<T> = (raw, path) => {
    if (raw === undefined) return { ...fallback };
    if (!isJsonObject(raw)) {
      const using = malformed === fallback ? 'the defaults' : JSON.stringify(malformed);
      reject({ path, expect, got: raw, using });
      return { ...malformed };
    }
    const named = new Set<string>();
    const read: FieldReader = (field, reader) => {
      named.add(field);
      return reader(raw[field], `${path}.${field}`);
    };
    const parsed = fields(read);
    const unread = Object.fromEntries(Object.entries(raw).filter(([key]) => !named.has(key)));
    return { ...fallback, ...unread, ...parsed };
  };
  const unused = (raw: JsonObject): string[] => {
    const known = new Set<string>();
    const parsed = fields((field, reader) => {
      known.add(field);
      return reader(undefined, field);
    });
    // A default that `fields` leaves out, such as embeddings.provider, is read elsewhere.
    for (const key of Object.keys(fallback)) if (!Object.hasOwn(parsed, key)) known.add(key);
    return Object.keys(raw).filter((key) => !known.has(key));
  };
  return Object.assign(readBlock, { unused });
}

const isNumber: Guard<number> = (value): value is number =>
  isJsonNumber(value) && Number.isFinite(value);
const isCount: Guard<number> = (value): value is number => isNumber(value) && value >= 0;
const isPositive: Guard<number> = (value): value is number => isNumber(value) && value > 0;
const isFraction: Guard<number> = (value): value is number =>
  isNumber(value) && value >= 0 && value <= 1;
const isBasisPoints: Guard<number> = (value): value is number =>
  isJsonNumber(value) && Number.isInteger(value) && value >= 0 && value <= BASIS_POINTS;
const isTextList: Guard<string[]> = (value): value is string[] =>
  Array.isArray(value) && value.every(isJsonString);

function oneOf<T extends string>(...allowed: readonly T[]): Guard<T> {
  return (value): value is T => knownOption(allowed, value) !== undefined;
}

function either<A extends JsonValue | undefined, B extends JsonValue | undefined>(
  first: Guard<A>,
  second: Guard<B>,
): Guard<A | B> {
  return (value): value is A | B => first(value) || second(value);
}

export const flag = (fallback: boolean, absent: boolean = fallback): Reader<boolean> =>
  check('true or false', isJsonBoolean, fallback, absent);
export const count = (fallback: number): Reader<number> =>
  check('a number, 0 or more', isCount, fallback);
export const fraction = (fallback: number): Reader<number> =>
  check('a number from 0 to 1', isFraction, fallback);
export const finite = (fallback: number): Reader<number> =>
  check('a finite number', isNumber, fallback);
export const textList = (fallback: string[]): Reader<string[]> =>
  check('a list of strings', isTextList, fallback);
export const basisPoints = (fallback: number): Reader<number> =>
  check(`an integer from 0 to ${BASIS_POINTS}`, isBasisPoints, fallback);

export function flagOrAuto(fallback: boolean | 'auto'): Reader<boolean | 'auto'> {
  return check('true, false or "auto"', either(isJsonBoolean, oneOf('auto')), fallback);
}

/** A missing value reads as null, which means every one; a malformed one reads as the empty
 * list. */
export function textListOrAll(expect: string): Reader<string[] | null> {
  return check(
    expect,
    (value): value is string[] | null => value === null || isTextList(value),
    [],
    null,
  );
}

/** `fallback` may be undefined for a setting that has no default. */
export function positive<F extends number | undefined>(fallback: F): Reader<number | F> {
  return check<number | F>('a number above 0', isPositive, fallback);
}

export function text<F extends string | undefined>(fallback: F): Reader<string | F> {
  return check<string | F>('a string', isJsonString, fallback);
}

export function choice<T extends string, F extends T | undefined>(
  fallback: F,
  ...allowed: readonly T[]
): Reader<T | F> {
  return check<T | F>(
    `one of ${allowed.map((option) => JSON.stringify(option)).join(', ')}`,
    oneOf(...allowed),
    fallback,
  );
}
