// One rule page for each project: which pages a reader gets, how the one page of an older hippo comes
// apart, and the line numbers that stay with their rules. Pure.
import { projectNames, type ProjectRef } from '../../base/scope/project-identity.js';
import { mayStay, type Line, type RulePage } from './page.js';

export interface RuleBook {
  /** An older hippo does not know this number, so it neither reads the file nor writes over it. */
  readonly version: 2;
  /** By project id; '' is home and folders with no project. */
  readonly pages: Readonly<Record<string, RulePage>>;
  /** The next line number; it only goes up, because `drop` takes a number and no project. */
  readonly nextLine: number;
  /** Typed builds read each project up to here; null before the first finished one. */
  readonly readTo: string | null;
  /** Set when the move from an older page asks for a build, until a typed build ends: how many of its
   * lines are on no page. */
  readonly lostLines?: number;
  /** The read mark of an older page with a note of no project: up to here, messages are read again. */
  readonly readBefore?: string;
  /** The dropped lines of an older hippo. They name no project, so no prompt holds them. */
  readonly droppedBefore?: RulePage['dropped'];
}

/** The key of a project's page. A Mac and a Linux computer spell one accent apart. */
export const pageKey = (project: string | null): string => project?.normalize('NFC') ?? '';

/** The page under `key`. A folder can be named like a property that each object has. */
export const pageAt = (book: RuleBook, key: string): RulePage | undefined =>
  Object.hasOwn(book.pages, key) ? book.pages[key] : undefined;

/** The pages of this project: its id, and the ids it had before. In no project, the page of home. */
export const pagesFor = (book: RuleBook, current: ProjectRef): RulePage[] =>
  [...new Set(projectNames(current).map(pageKey))].flatMap((id) => pageAt(book, id) ?? []);

export const linesOf = (pages: readonly (RulePage | undefined)[]): Line[] =>
  pages.flatMap((p) => p?.page?.lines ?? []);

/** The newest of these times, by the clock; null when there is none. */
export const latest = (times: readonly (string | null | undefined)[]): string | null =>
  times
    .flatMap((at) => at ?? [])
    .sort((a, b) => Date.parse(a) - Date.parse(b))
    .at(-1) ?? null;

// An older hippo named a note of a deleted folder so. A page for it would show in no chat.
const DELETED = ' (deleted folder)';

/** The part of the one page that the notes of one project made. */
function partOf(
  old: RulePage,
  key: string,
  keys: ReadonlyMap<number, string>,
  readTo: string | null,
): RulePage {
  const notes = old.notes.filter((note) => keys.get(note.id) === key);
  // Field by field, so no mark of a deleted folder stays. A dropped line names no project: on a page,
  // it would enter that project's model calls.
  const part: RulePage = { version: 1, readTo, nextId: old.nextId, notes, page: null, dropped: [] };
  if (old.page === null) return part;
  const touched = old.page.lines.filter((line) => line.from.some((id) => keys.get(id) === key));
  const lines = touched.filter((line) => line.from.every((id) => keys.get(id) === key));
  // An older hippo could add the marks of deleted folders after a space.
  const readThen = (old.page.joinedTo?.split(' ')[0] || null) === old.readTo;
  // A part that lost a line is due for a join, which makes that rule again from its notes. '' is no
  // read mark, so the join is due also when nothing is read.
  const joinedTo = readThen && lines.length === touched.length ? readTo : '';
  return { ...part, page: { builtAt: old.page.builtAt, joinedTo, lines } };
}

/** The one page of an older hippo, taken apart by the project of its notes. A note with no project,
 * or of a deleted folder, goes, and a line stays when all its notes are of one other project. */
export function bookOf(old: RulePage): RuleBook {
  const named = old.notes.filter(
    (note) => note.project !== null && !note.project.endsWith(DELETED),
  );
  // The file cannot say where a note with no project was typed, so the messages are read again.
  const again = old.notes.some((note) => note.project === null);
  const readTo = again ? null : old.readTo;
  const keys = new Map(named.map((note) => [note.id, pageKey(note.project)]));
  const pages = Object.fromEntries(
    [...new Set(keys.values())].map((key) => [key, partOf(old, key, keys, readTo)]),
  );
  const was = old.page?.lines ?? [];
  const lost = was.length - linesOf(Object.values(pages)).length;
  const ask = lost > 0 || was.some((line) => line.project === null);
  const numbers = was.map((line) => line.n);
  return {
    version: 2,
    pages,
    // With no line left, the dropped lines still tell how many numbers were used.
    nextLine: Math.max(old.dropped.length, ...numbers) + 1,
    readTo,
    ...(ask && { lostLines: lost }),
    ...(again && old.readTo !== null && { readBefore: old.readTo }),
    ...(old.dropped.length > 0 && { droppedBefore: old.dropped }),
  };
}

/** `book` with no message to read again: after a delete, an old message could bring a name back. */
export function readOnce({ readBefore, ...book }: RuleBook): RuleBook {
  if (readBefore === undefined) return book;
  const mark = (readTo: string | null) => latest([readTo, readBefore]);
  const moved = (page: RulePage): RulePage => {
    const readTo = mark(page.readTo);
    const { page: was } = page;
    // A joined page stays joined, as no note of it is new.
    const joined = was && was.joinedTo === page.readTo;
    return { ...page, readTo, page: joined ? { ...was, joinedTo: readTo } : was };
  };
  const pages = Object.fromEntries(
    Object.entries(book.pages).map(([key, page]) => [key, moved(page)]),
  );
  return { ...book, pages, readTo: mark(book.readTo) };
}

/** `book` with the page of one project, less the lines that `droppedBefore` holds off. A line with the
 * words of an old line of the page keeps its number, and each other line gets one never used. */
export function withPage(book: RuleBook, key: string, page: RulePage): RuleBook {
  const free = linesOf([pageAt(book, key)]);
  let { nextLine } = book;
  const stays = (line: Line): boolean => {
    const cited = page.notes.filter((note) => line.from.includes(note.id));
    return mayStay({ line, cited }, book.droppedBefore ?? []);
  };
  const lines = (page.page?.lines ?? []).filter(stays).map((line) => {
    const at = free.findIndex((was) => was.text === line.text);
    return { ...line, n: at < 0 ? nextLine++ : free.splice(at, 1)[0].n };
  });
  const numbered = page.page === null ? page : { ...page, page: { ...page.page, lines } };
  return { ...book, nextLine, pages: { ...book.pages, [key]: numbered } };
}
