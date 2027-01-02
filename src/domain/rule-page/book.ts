// One rule page for each project: which pages a reader gets, and the line numbers that stay with their
// rules. Pure.
import {
  isFolderId,
  projectId,
  projectNames,
  type ProjectRef,
} from '../../base/scope/project-identity.js';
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
    | 'no-plan' // no plan pays: each later chat end looks again
    | 'off'
    | AutoOn;
}

/** The book before there is a file. */
export const NO_BOOK: RuleBook = {
  version: 2,
  pages: {},
  nextLine: 1,
  readTo: null,
  builtAt: null,
};

/** Automatic is on, for messages typed after `since`. */
export interface AutoOn {
  readonly since: string;
  readonly anyLogin?: true;
  /** Times of the messages that are read. */
  readonly read?: readonly string[];
  /** Calls made on one day. */
  readonly calls?: { readonly day: string; readonly n: number };
  /** Why the last run stopped. */
  readonly stopped?: { readonly at: string; readonly why: string };
}

/** The switch when automatic is on, else undefined. */
export const switchedOn = (auto: RuleBook['auto']) => (auto instanceof Object ? auto : undefined);

/** The key of a project's page. A Mac and a Linux computer spell one accent apart. */
export const pageKey = (project: string | null): string => project?.normalize('NFC') ?? '';

/** The page under `key`. A folder can be named like a property that each object has. */
export const pageAt = (book: RuleBook, key: string): RulePage | undefined =>
  Object.hasOwn(book.pages, key) ? book.pages[key] : undefined;

const pageKeys = (book: RuleBook, current: ProjectRef): string[] =>
  [...new Set(projectNames(current).map(pageKey))].filter((key) => pageAt(book, key));

/** The pages of this project: under its id, and under each id it had before, so a new name hides no
 * rule. In no project, the page of home. */
export const pagesFor = (book: RuleBook, current: ProjectRef): RulePage[] =>
  pageKeys(book, current).map((key) => book.pages[key]);

export const linesOf = (pages: readonly (RulePage | undefined)[]): Line[] =>
  pages.flatMap((p) => p?.page?.lines ?? []);

/** The newest of these times, by the clock; null when there is none. */
export const latest = (times: readonly (string | null | undefined)[]): string | null =>
  times
    .flatMap((at) => at ?? [])
    .sort((a, b) => Date.parse(a) - Date.parse(b))
    .at(-1) ?? null;

export const isBuilt = (book: RuleBook | null): boolean => (book?.builtAt ?? null) !== null;

/** `book` where this project's page holds the pages that its folder made under a name of its own.
 * A page under a remote's id stays apart, since another checkout can still go by that id. */
export function withFolderPages(book: RuleBook, current: ProjectRef): RuleBook {
  const own = pageKey(projectId(current));
  const moved = pageKeys(book, current).filter((key) => key !== own && isFolderId(key));
  if (moved.length === 0) return book;
  const page = [...moved, own].flatMap((key) => pageAt(book, key) ?? []).reduce(joined);
  const stay = Object.entries(book.pages).filter(([key]) => !moved.includes(key));
  const notes = page.notes.map((note) => ({ ...note, project: own }));
  return { ...book, pages: { ...Object.fromEntries(stay), [own]: { ...page, notes } } };
}

/** Two pages as one that waits for its join. Each line keeps its number. */
function joined(a: RulePage, b: RulePage): RulePage {
  const idOf = (id: number): number => a.nextId + id;
  const moved = linesOf([b]).map((line) => ({ ...line, from: line.from.map(idOf) }));
  const builtAt = latest([a.page?.builtAt, b.page?.builtAt]);
  // The earlier time: a message read twice does less harm than one never read.
  const aFirst = a.readTo === null || latest([a.readTo, b.readTo]) === b.readTo;
  return {
    version: 1,
    readTo: aFirst ? a.readTo : b.readTo,
    nextId: a.nextId + b.nextId,
    notes: [...a.notes, ...b.notes.map((note) => ({ ...note, id: idOf(note.id) }))],
    page: builtAt === null ? null : { builtAt, joinedTo: null, lines: [...linesOf([a]), ...moved] },
    dropped: [...a.dropped, ...b.dropped],
  };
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
