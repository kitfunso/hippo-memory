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
import { errorClassFields, errorCode, errorMessage, log } from '../base/util/log.js';
import { NO_BOOK, type RuleBook } from '../domain/rule-page/book.js';
import type { RulePage } from '../domain/rule-page/page.js';
import { removeFile, writeFileAtomic } from '../host/atomic-write.js';
import { takeFileLock } from '../host/file-lock.js';
import { readTextFile } from '../host/json-file.js';
import { ignoreMachineFiles } from '../host/key-gitignore.js';
import { PRIVATE_DIR } from '../host/private-dir.js';

export type RulePageFile =
  | { readonly kind: 'none' }
  | { readonly kind: 'book'; readonly book: RuleBook }
  | { readonly kind: 'unreadable'; readonly path: string; readonly cause: unknown };

const PAGES_FILE = 'rule-pages.json';
// The one page for all projects of an older hippo, which still reads it after a return to it.
const OLD_PAGE_FILE = 'rule-page.json';

export const rulePagesPath = (globalRoot: string): string => path.join(globalRoot, PAGES_FILE);

export const oldPagePath = (globalRoot: string): string => path.join(globalRoot, OLD_PAGE_FILE);

export const isRulePageFile = (file: string): boolean =>
  file === PAGES_FILE || file === OLD_PAGE_FILE;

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

const absentOr =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value);

// A page: one value of `pages`, and the whole file of an older hippo.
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
  dropped: listOf(objectOf({ text, at: text })),
  joinTry: absentOr(objectOf({ nextId: num, day: absentOr(text) })),
});

const onCheck = objectOf({
  since: date,
  anyLogin: absentOr((value) => value === true),
  read: absentOr(listOf(date)),
  calls: absentOr(objectOf({ day: text, n: num })),
  stopped: absentOr(objectOf({ at: date, why: text })),
});
const autoCheck: Check = (value) =>
  value === undefined ||
  value === 'told-next' ||
  value === 'ask-next' ||
  value === 'no-plan' ||
  value === 'off' ||
  onCheck(value);

const bookCheck = objectOf({
  version: (value) => value === 2,
  auto: autoCheck,
  pages: (value) =>
    value !== undefined && isJsonObject(value) && Object.values(value).every(pageCheck),
  nextLine: num,
  readTo: orNull(date),
  builtAt: orNull(date),
});

const isRulePage = (value: JsonValue): value is JsonValue & RulePage => pageCheck(value);
const isRuleBook = (value: JsonValue): value is JsonValue & RuleBook => bookCheck(value);

/** The pages on disk. */
export function readRuleBook(globalRoot: string): RulePageFile {
  const file = rulePagesPath(globalRoot);
  try {
    const value = parseJson(readTextFile(file));
    if (!isRuleBook(value)) throw new TypeError('not the form of a rule page');
    return { kind: 'book', book: value };
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'none' };
    return { kind: 'unreadable', path: file, cause: error };
  }
}

/** One look, with no read: an older hippo left its page. */
export const hasOldPage = (globalRoot: string): boolean => fs.existsSync(oldPagePath(globalRoot));

/** The page of an older hippo, for a person delete only; null when there is none that hippo can read. */
export function readOldPage(globalRoot: string): RulePage | null {
  if (!hasOldPage(globalRoot)) return null;
  try {
    const value = parseJson(readTextFile(oldPagePath(globalRoot)));
    return isRulePage(value) ? value : null;
  } catch (error) {
    log.debug('rule page: the old page cannot be read', errorClassFields(error));
    return null;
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

export const writeRuleBook = (globalRoot: string, book: RuleBook): void =>
  writeJson(rulePagesPath(globalRoot), book);

/** For a person delete only: hippo else leaves the page of an older hippo as it is. */
export const writeOldPage = (globalRoot: string, page: RulePage): void =>
  writeJson(oldPagePath(globalRoot), page);

/** Deletes the pages and the old page; says which of the two were there. With `keep`, that book is
 * written in place of the pages. */
export function deleteRulePages(globalRoot: string, keep?: RuleBook) {
  const gone = (file: string, left?: RuleBook): boolean => {
    const there = fs.existsSync(file);
    // Written over, not deleted first, so the switch is never off the disk.
    if (left) writeJson(file, left);
    else if (there) removeFile(file);
    return there;
  };
  return { pages: gone(rulePagesPath(globalRoot), keep), old: gone(oldPagePath(globalRoot)) };
}

/** How long a command or a run waits for another writer; a chat start and a typed build do not. */
export const LOCK_WAIT_MS = 1_000;
const LOCK_TICK_MS = 20;

export function takeRulePageLock(globalRoot: string, waitMs = 0) {
  fs.mkdirSync(globalRoot, PRIVATE_DIR);
  // The pages need no database, and only opening one would else keep these files out of git.
  ignoreMachineFiles(globalRoot);
  const file = `${rulePagesPath(globalRoot)}.lock`;
  const idle = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + waitMs;
  let take = takeFileLock(file);
  while (take.kind === 'held' && Date.now() < deadline) {
    Atomics.wait(idle, 0, 0, LOCK_TICK_MS);
    take = takeFileLock(file);
  }
  return { file, take };
}

/** One change to the book that is on disk now, under the lock; false when nothing was written. */
export function changeBook(
  globalRoot: string,
  change: (book: RuleBook) => RuleBook | null,
  waitMs = LOCK_WAIT_MS,
): boolean {
  const { take } = takeRulePageLock(globalRoot, waitMs);
  if (take.kind !== 'taken') return false;
  try {
    const file = readRuleBook(globalRoot);
    const next =
      file.kind === 'unreadable' ? null : change(file.kind === 'book' ? file.book : NO_BOOK);
    if (next !== null) writeRuleBook(globalRoot, next);
    return next !== null;
  } finally {
    take.lock.release();
  }
}
