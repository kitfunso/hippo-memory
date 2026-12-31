// One rule page for each project: which pages a reader gets, how the one page of an older hippo comes
// apart, and the line numbers that stay with their rules. Pure.
import { projectNames, type ProjectRef } from '../../base/scope/project-identity.js';
import type { Line, RulePage } from './page.js';

export interface RuleBook {
  /** An older hippo does not know this number, so it neither reads the file nor writes over it. */
  readonly version: 2;
  /** By project id; '' is home and folders with no project. */
  readonly pages: Readonly<Record<string, RulePage>>;
  /** The next line number; it only goes up, because `drop` takes a number and no project. */
  readonly nextLine: number;
  /** Typed builds read each project up to here; null before the first finished one. */
  readonly readTo: string | null;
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

/** The part of the one page that the notes of one project made. */
function partOf(old: RulePage, key: string, keys: ReadonlyMap<number, string>): RulePage {
  const notes = old.notes.filter((note) => keys.get(note.id) === key);
  const part: RulePage = { ...old, notes };
  if (old.page === null) return part;
  const touched = old.page.lines.filter((line) => line.from.some((id) => keys.get(id) === key));
  const lines = touched.filter((line) => line.from.every((id) => keys.get(id) === key));
  // A part that lost a line is due for a join, which makes that rule again from its notes.
  const joinedTo = lines.length === touched.length ? old.page.joinedTo : null;
  return { ...part, page: { ...old.page, lines, joinedTo } };
}

/** The one page of an older hippo, taken apart by the project of its notes. A line stays when all its
 * notes are of one project. */
export function bookOf(old: RulePage): RuleBook {
  const keys = new Map(old.notes.map((note) => [note.id, pageKey(note.project)]));
  const projects = [...new Set(keys.values())];
  // A dropped line names no project: beside a second one, it could enter that one's model call.
  const whose = { ...old, dropped: projects.length === 1 ? old.dropped : [] };
  const pages = Object.fromEntries(projects.map((key) => [key, partOf(whose, key, keys)]));
  const numbers = old.page?.lines.map((line) => line.n) ?? [];
  return { version: 2, pages, nextLine: Math.max(0, ...numbers) + 1, readTo: old.readTo };
}

/** `book` with the page of one project. A line that shares a note with an old line keeps its number,
 * and each other line gets one that was never used. */
export function withPage(book: RuleBook, key: string, page: RulePage): RuleBook {
  const free = linesOf([pageAt(book, key)]);
  let { nextLine } = book;
  const lines = (page.page?.lines ?? []).map((line) => {
    const at = free.findIndex((was) => was.from.some((id) => line.from.includes(id)));
    return { ...line, n: at < 0 ? nextLine++ : free.splice(at, 1)[0].n };
  });
  const numbered = page.page === null ? page : { ...page, page: { ...page.page, lines } };
  return { ...book, nextLine, pages: { ...book.pages, [key]: numbered } };
}
