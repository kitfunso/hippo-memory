// Where the rule page lives, its form on disk, and the lock that keeps one writer at a time.
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  isJsonNumber,
  isJsonObject,
  isJsonString,
  parseJson,
  type JsonValue,
} from '../base/util/json.js';
import { errorCode, errorMessage } from '../base/util/log.js';
import { bookOf, type RuleBook } from '../domain/rule-page/book.js';
import type { RulePage } from '../domain/rule-page/page.js';
import { removeFile, writeFileAtomic } from '../host/atomic-write.js';
import { takeFileLock } from '../host/file-lock.js';
import { readTextFile } from '../host/json-file.js';
import { ignoreMachineFiles } from '../host/key-gitignore.js';
import { PRIVATE_DIR } from '../host/private-dir.js';

export type RulePageFile =
  | { readonly kind: 'none' }
  // `old`: the file is still the one page of an older hippo.
  | { readonly kind: 'book'; readonly book: RuleBook; readonly old?: true }
  | { readonly kind: 'unreadable'; readonly path: string; readonly cause: unknown };

export const rulePagePath = (globalRoot: string): string => path.join(globalRoot, 'rule-page.json');

/** Where the page of an older hippo is kept when it is written over. */
export const oldPagePath = (globalRoot: string): string =>
  path.join(globalRoot, 'backups', 'rule-page-1.json');

type Check = (value: JsonValue | undefined) => boolean;

const text: Check = (value) => isJsonString(value);
const date: Check = (value) => isJsonString(value) && !Number.isNaN(Date.parse(value));
const num: Check = (value) => isJsonNumber(value);
const orNull =
  (check: Check): Check =>
  (value) =>
    value === null || check(value);
const listOf =
  (check: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(check);
const objectOf =
  (fields: Record<string, Check>): Check =>
  (value) =>
    value !== undefined &&
    isJsonObject(value) &&
    Object.entries(fields).every(([k, check]) => check(value[k]));

const droppedLines = listOf(objectOf({ text, at: text }));

// A page: the whole file of an older hippo, and one value of `pages` today.
const pageCheck = objectOf({
  version: (value) => value === 1,
  readTo: orNull(date),
  nextId: num,
  notes: listOf(
    objectOf({ id: num, rule: text, applies: text, at: text, project: orNull(text), quote: text }),
  ),
  page: orNull(
    objectOf({
      builtAt: date,
      joinedTo: orNull(text),
      lines: listOf(objectOf({ n: num, text, project: orNull(text), from: listOf(num) })),
    }),
  ),
  dropped: droppedLines,
});

const bookCheck = objectOf({
  // A later version has another form, so it is never read as this one nor written over.
  version: (value) => value === 2,
  pages: (value) =>
    value !== undefined && isJsonObject(value) && Object.values(value).every(pageCheck),
  nextLine: num,
  readTo: orNull(date),
  lostLines: (value) => value === undefined || num(value),
  readBefore: (value) => value === undefined || date(value),
  droppedBefore: (value) => value === undefined || droppedLines(value),
});

const isRulePage = (value: JsonValue): value is JsonValue & RulePage => pageCheck(value);
const isRuleBook = (value: JsonValue): value is JsonValue & RuleBook => bookCheck(value);

/** The pages on disk; the one page of an older hippo comes apart here and on disk at the next write. */
export function readRuleBook(globalRoot: string): RulePageFile {
  const file = rulePagePath(globalRoot);
  try {
    const value = parseJson(readTextFile(file));
    if (isRuleBook(value)) return { kind: 'book', book: value };
    if (!isRulePage(value)) throw new TypeError('not the form of a rule page');
    return { kind: 'book', book: bookOf(value), old: true };
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'none' };
    return { kind: 'unreadable', path: file, cause: error };
  }
}

/** The file when an older hippo wrote it, else null. */
function oldPageIn(file: string): RulePage | null {
  try {
    const value = parseJson(readTextFile(file));
    return isRulePage(value) ? value : null;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

function writeJson(file: string, value: RuleBook | RulePage): void {
  try {
    writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, inPlace: false });
  } catch (error) {
    throw new Error(`The rule page was not saved to ${file}: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

/** Copies the page of an older hippo before it is written over; the copy's path when one was made. */
function keepOldPage(globalRoot: string): string | undefined {
  const file = rulePagePath(globalRoot);
  if (oldPageIn(file) === null) return undefined;
  const copy = oldPagePath(globalRoot);
  try {
    fs.mkdirSync(path.dirname(copy), PRIVATE_DIR);
    writeFileAtomic(copy, fs.readFileSync(file), { mode: 0o600, inPlace: false });
  } catch (error) {
    const why = `your old page could not be copied to ${copy}: ${errorMessage(error)}`;
    throw new Error(`The rule page was not saved, as ${why}`, { cause: error });
  }
  return copy;
}

/** The path of the copy when this write was the first over the page of an older hippo. */
export function writeRuleBook(globalRoot: string, book: RuleBook): string | undefined {
  const copy = keepOldPage(globalRoot);
  writeJson(rulePagePath(globalRoot), book);
  return copy;
}

/** Changes the page of an older hippo in its own form, so that a later copy of it has the change. */
export function changeOldPage(globalRoot: string, change: (page: RulePage) => RulePage): void {
  const file = rulePagePath(globalRoot);
  const old = oldPageIn(file);
  if (old !== null) writeJson(file, change(old));
}

/** Deletes the pages and the copy of an older one; says which of the two were there. */
export function deleteRulePage(globalRoot: string) {
  const gone = (file: string): boolean => {
    const there = fs.existsSync(file);
    // A file where the `backups` folder belongs must not stop `rules forget`.
    if (there) removeFile(file);
    return there;
  };
  return { page: gone(rulePagePath(globalRoot)), copy: gone(oldPagePath(globalRoot)) };
}

export function takeRulePageLock(globalRoot: string) {
  fs.mkdirSync(globalRoot, PRIVATE_DIR);
  // The page needs no database, and only opening one would else keep these files out of git.
  ignoreMachineFiles(globalRoot);
  const file = `${rulePagePath(globalRoot)}.lock`;
  return { file, take: takeFileLock(file) };
}
