// One rule page for each project: which pages a reader gets, and the line numbers that stay with their
// rules. Pure.
import { projectId, projectNames, type ProjectRef } from '../../base/scope/project-identity.js';
import type { Line, RulePage } from './page.js';

export interface RuleBook {
  /** A later version has another form, so it is never read as this one nor written over. */
  readonly version: 2;
  /** By project id; '' is home and folders with no project. */
  readonly pages: Readonly<Record<string, RulePage>>;
  /** The next line number; it only goes up, because `drop` takes a number and no project. */
  readonly nextLine: number;
  /** No build reads a message up to here; null until a build ends or a person delete sets it. */
  readonly readTo: string | null;
  /** When the last build ended with each project read; null until one has. A stopped build leaves it. */
  readonly builtAt: string | null;
  /** Automatic builds; absent until hippo looks. The two `-next` states wait for a person's chat. */
  readonly auto?:
    | 'told-next' // a plan pays: the next chat start prints the line
    | 'ask-next' // a company plan, or no plan name: the next chat start asks through the agent
    | 'off'
    | { readonly since: string; readonly anyLogin?: true }; // on, for messages typed after `since`
}

/** The switch when automatic is on, else undefined. */
export const switchedOn = (auto: RuleBook['auto']) => (auto instanceof Object ? auto : undefined);

/** The key of a project's page. A Mac and a Linux computer spell one accent apart. */
export const pageKey = (project: string | null): string => project?.normalize('NFC') ?? '';

/** The page under `key`. A folder can be named like a property that each object has. */
export const pageAt = (book: RuleBook, key: string): RulePage | undefined =>
  Object.hasOwn(book.pages, key) ? book.pages[key] : undefined;

/** The page of this project: under its id, else under an id it had before. In no project, the page
 * of home. */
export const pageFor = (book: RuleBook, current: ProjectRef): RulePage | undefined =>
  projectNames(current).flatMap((id) => pageAt(book, pageKey(id)) ?? [])[0];

export const linesOf = (pages: readonly (RulePage | undefined)[]): Line[] =>
  pages.flatMap((p) => p?.page?.lines ?? []);

/** The newest of these times, by the clock; null when there is none. */
export const latest = (times: readonly (string | null | undefined)[]): string | null =>
  times
    .flatMap((at) => at ?? [])
    .sort((a, b) => Date.parse(a) - Date.parse(b))
    .at(-1) ?? null;

export const isBuilt = (book: RuleBook | null): boolean => (book?.builtAt ?? null) !== null;

/** `book` where a build of this project goes on from the page under an id it had before. That page
 * stays, since another checkout can still go by the earlier id. */
export function withOwnPage(book: RuleBook, current: ProjectRef): RuleBook {
  const key = pageKey(projectId(current));
  const page = pageFor(book, current);
  if (page === undefined || page === pageAt(book, key)) return book;
  return withPage(book, key, {
    ...page,
    notes: page.notes.map((note) => ({ ...note, project: key })),
  });
}

/** `book` with the page of one project. A line with the words of an old line of the page keeps its
 * number, and each other line gets one never used. */
export function withPage(book: RuleBook, key: string, page: RulePage): RuleBook {
  const free = linesOf([pageAt(book, key)]);
  let { nextLine } = book;
  const lines = (page.page?.lines ?? []).map((line) => {
    const at = free.findIndex((was) => was.text === line.text);
    return { ...line, n: at < 0 ? nextLine++ : free.splice(at, 1)[0].n };
  });
  const numbered = page.page === null ? page : { ...page, page: { ...page.page, lines } };
  return { ...book, nextLine, pages: { ...book.pages, [key]: numbered } };
}
