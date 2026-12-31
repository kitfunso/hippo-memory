// `hippo rules`: show the rule pages, build them from the messages you typed, drop a line, or delete them.
import { READ_ONLY_REFUSAL } from '../../base/errors/read-only.js';
import type { Llm } from '../../base/ports/llm.js';
import { inGlobalStore, type ProjectRef } from '../../base/scope/project-identity.js';
import { envAnthropicApiKey, envReadOnly } from '../../base/util/env.js';
import { errorMessage } from '../../base/util/log.js';
import { estimateTokens } from '../../base/util/token-text.js';
import {
  pageAt,
  pageKey,
  pagesFor,
  withNumbers,
  type RuleBook,
} from '../../domain/rule-page/book.js';
import { buildRulePage, type BuildInput } from '../../domain/rule-page/build.js';
import {
  dropLine,
  joinMark,
  JOIN_SYSTEM,
  linesIn,
  PAGE_TOKENS,
  pageText,
  READ_SYSTEM,
  type Line,
  type Message,
  type RulePage,
} from '../../domain/rule-page/page.js';
import { loadConfig } from '../../host/config-file.js';
import { tryReadJsonFile } from '../../host/json-file.js';
import { resolveCommand } from '../../host/spawn-argv.js';
import { claudeCodeLlm } from '../../infra/claude-code-llm.js';
import {
  deleteRulePage,
  readRuleBook,
  takeRulePageLock,
  writeRuleBook,
} from '../../infra/rule-page-file.js';
import { typedHistory, type LeftOutReason, type TypedHistory } from '../capture/typed-history.js';
import { hippoPluginIsOn, resolveJsonHookPaths } from '../hooks-install/json-hooks.js';
import { cliInfra } from './api-context.js';
import { cliGlobalRoot } from './cli-global.js';
import { CliExit, fail } from './exit.js';
import { boolFlag, type CommandContext } from './flag-values.js';
import { printError } from './output.js';
import { noPageReason } from './session-rules.js';
import { workingFolder } from './shared.js';

const USAGE =
  'Usage: hippo rules [--all] | hippo rules build [--deleted-folders] [--dry-run] | ' +
  'hippo rules drop <n> | hippo rules forget';
const NO_PAGE = 'No page yet: hippo rules build';
const UNFINISHED = 'The build did not finish: run hippo rules build again';
const PROGRESS_MS = 3_000;
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const NO_BOOK: RuleBook = { version: 2, pages: {}, nextLine: 1, readTo: null };

const say = (line: string): void => console.log(line);
const count = (n: number, one: string, many = `${one}s`): string =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const shortDay = (at: string | number): string =>
  new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

const LEFT_OUT = {
  'saving is off': ['its settings say so', 'their settings say so'],
  'shared store': ['its store is shared', 'their stores are shared'],
  'settings hippo cannot read': [
    'hippo cannot read its settings',
    'hippo cannot read their settings',
  ],
  'folder is gone': ['it is gone', 'they are gone'],
} as const satisfies Record<LeftOutReason, readonly [string, string]>;

/** The hook that prints the page, set by `hippo hook install` or by the plugin. */
function sessionRulesHookIsOn(): boolean {
  const settings = tryReadJsonFile(resolveJsonHookPaths('claude-code').settings);
  return (
    hippoPluginIsOn(settings) || JSON.stringify(settings ?? '').includes('hippo session-rules')
  );
}

async function locked(globalRoot: string, run: () => void | Promise<void>): Promise<void> {
  const { file, take } = takeRulePageLock(globalRoot);
  if (take.kind === 'held') fail('A build runs now, try again when it ends.');
  if (take.kind === 'unusable') fail(`Cannot lock ${file}: ${errorMessage(take.cause)}`);
  try {
    await run();
  } finally {
    take.lock.release();
  }
}

/** The pages on file, or null when there is no file. */
function storedBook(globalRoot: string): RuleBook | null {
  const file = readRuleBook(globalRoot);
  if (file.kind === 'unreadable') {
    fail(`Cannot read ${file.path}. Delete it with: hippo rules forget`);
  }
  return file.kind === 'book' ? file.book : null;
}

function refuseNoPage(tenantId: string): void {
  const reason = noPageReason(tenantId);
  if (reason !== null) fail(reason);
}

function sayLines(lines: readonly Line[]): void {
  for (const line of lines) say(`${String(line.n).padStart(3)}  ${line.text}`);
  const cut = lines.length - linesIn(pageText(lines, PAGE_TOKENS));
  if (cut > 0) {
    say(`Too long for one session start: it leaves out up to ${count(cut, 'line')} at the end.`);
  }
}

const linesOf = (pages: readonly (RulePage | undefined)[]): Line[] =>
  pages.flatMap((p) => p?.page?.lines ?? []);
const pageName = (key: string): string => (key === '' ? 'Home and folders with no project' : key);
const isUnjoined = (page: RulePage): boolean =>
  page.page === null || page.page.joinedTo !== joinMark(page);

/** The pages of one project: its own, and those under the ids it had before. */
function showPages(pages: readonly RulePage[]): void {
  const made = pages.flatMap((p) => p.page?.builtAt ?? []);
  if (made.length === 0) return say(UNFINISHED);
  const lines = linesOf(pages);
  if (lines.length === 0) say('No lasting rules found.');
  else {
    const newest = Math.max(...made.map((at) => Date.parse(at)));
    say(`Your rules    ${count(lines.length, 'line')}, made ${shortDay(newest)}`);
    sayLines(lines);
  }
  if (pages.some(isUnjoined)) say('The last build did not finish.');
}

function currentProject(): ProjectRef {
  const infra = cliInfra();
  return inGlobalStore(infra.machine.projectIdentity(workingFolder({ infra })));
}

function show(globalRoot: string, all: boolean): void {
  const book = storedBook(globalRoot);
  if (book === null) return say(NO_PAGE);
  const mine = pagesFor(book, currentProject());
  if (mine.length === 0) say('No rules for this project yet.');
  else showPages(mine);
  const others = Object.entries(book.pages).filter(
    ([, page]) => !mine.includes(page) && linesOf([page]).length > 0,
  );
  if (!all) {
    if (others.length > 0) say(`${count(others.length, 'other page')}: hippo rules --all`);
    return;
  }
  for (const [key, page] of others) {
    say(`\n${pageName(key)}`);
    showPages([page]);
  }
}

async function drop(globalRoot: string, n: number): Promise<void> {
  await locked(globalRoot, () => {
    const book = storedBook(globalRoot);
    if (book === null) fail(NO_PAGE);
    for (const [key, page] of Object.entries(book.pages)) {
      const line = page.page?.lines.find((l) => l.n === n);
      if (line === undefined) continue;
      const without = dropLine(page, n, cliInfra().clock().toISOString());
      writeRuleBook(globalRoot, { ...book, pages: { ...book.pages, [key]: without } });
      return say(`Removed: ${line.text}`);
    }
    const pages = Object.values(book.pages);
    if (pages.length > 0 && pages.every((p) => p.page === null)) fail(UNFINISHED);
    fail(`There is no line ${n} on any page. hippo rules --all shows the numbers.`);
  });
}

async function forget(globalRoot: string): Promise<void> {
  await locked(globalRoot, () => {
    say(
      deleteRulePage(globalRoot)
        ? 'Deleted the page and its notes.'
        : 'No page yet, so nothing to delete.',
    );
  });
}

async function scan(book: RuleBook, deletedFolders: boolean): Promise<TypedHistory> {
  // For deleted folders this date only bounds what counts as left out: each page has its own marks.
  const marked = Object.values(book.pages).flatMap((p) => p.deletedReadTo ?? []);
  const newest = marked.sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;
  const since = deletedFolders ? newest : book.readTo;
  say('Looking through your Claude Code sessions.');
  let last = performance.now();
  const onProgress = (done: number, of: number): void => {
    if (performance.now() - last < PROGRESS_MS) return;
    last = performance.now();
    say(`Read ${done.toLocaleString('en-US')} of ${count(of, 'session file')}.`);
  };
  const marks = (project: string | null) => pageAt(book, pageKey(project));
  return typedHistory(since, { deletedFolders, marks, onProgress });
}

function sayHistory(history: TypedHistory, deletedFolders: boolean): void {
  const { messages, leftOut, unreadFiles } = history;
  if (messages.length === 0) say('No new messages.');
  else {
    const projects = new Set(messages.flatMap((m) => m.project ?? [])).size;
    const from = projects === 0 ? '' : ` from ${count(projects, 'project')}`;
    say(`${count(messages.length, 'message')}${from} since ${shortDay(messages[0].at)}.`);
  }
  for (const [reason, folders] of leftOut) {
    const [one, many] = LEFT_OUT[reason];
    say(`${count(folders, 'folder is', 'folders are')} left out: ${folders === 1 ? one : many}.`);
    if (reason === 'folder is gone' && !deletedFolders) {
      say('To read them: hippo rules build --deleted-folders');
    }
  }
  for (const file of unreadFiles) say(`Cannot read a session file, so it is left out: ${file}`);
}

function payer(command: string): string {
  const who = envAnthropicApiKey()
    ? 'ANTHROPIC_API_KEY is set: that key pays.'
    : 'Runs on your Claude plan or key, as Claude Code is set up.';
  return `${who} ${command} --dry-run stops before any call.`;
}

function refuseBuild(globalRoot: string): void {
  const config = loadConfig(globalRoot);
  if (!config.capture.userMessages) {
    fail(
      'capture.userMessages is false, so hippo reads no message and builds nothing. ' +
        'The page stays; hippo rules forget deletes it.',
    );
  }
  if (!config.pinnedInject.enabled) {
    fail('pinnedInject.enabled is false, so no page is built or shown.');
  }
  if (resolveCommand('claude') === null) {
    fail('claude was not found: install Claude Code, then run hippo rules build again.');
  }
}

/** Runs `work` with a signal that Ctrl-C and a kill abort, so no `claude` is left running. */
async function stoppable<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  // Not `once`: a second Ctrl-C would end hippo while it still stops `claude`.
  for (const name of SIGNALS) process.on(name, abort);
  try {
    return await work(controller.signal);
  } finally {
    for (const name of SIGNALS) process.removeListener(name, abort);
  }
}

/** What a build made: the pages it read that have lines, else each page that has. */
function sayBuilt(book: RuleBook, read: readonly string[], hookIsOn: boolean): void {
  const withLines = (keys: readonly string[]) =>
    keys.flatMap((key) => {
      const lines = linesOf([pageAt(book, key)]);
      return lines.length > 0 ? [{ key, lines }] : [];
    });
  const fresh = withLines(read);
  const shown = fresh.length > 0 ? fresh : withLines(Object.keys(book.pages));
  const last = shown.at(-1)?.lines.at(-1);
  if (last === undefined) return say('No lasting rules found.');
  // With pages of several projects, a page without its name could be taken for this project's.
  const many = Object.keys(book.pages).length > 1;
  for (const { key, lines } of shown) {
    if (many) say(`\n${pageName(key)}`);
    const tokens = estimateTokens(pageText(lines, Number.MAX_SAFE_INTEGER));
    say(`Your rules    ${count(lines.length, 'line')}, ${count(tokens, 'token')}`);
    sayLines(lines);
  }
  if (hookIsOn) {
    say(`New sessions start with ${many ? 'the page of their project' : 'this page'}.`);
  }
  say(`Wrong line? hippo rules drop ${last.n}`);
}

interface BuildFlags {
  readonly dryRun: boolean;
  readonly deletedFolders: boolean;
}

/** A project to build, with its new messages; none for a join that did not finish. */
type Due = readonly [key: string, messages: readonly Message[]];

/** A stopped build leaves the read time of the book behind the pages that it finished. */
function notYetRead(book: RuleBook, messages: readonly Message[]): Message[] {
  return messages.filter((m) => {
    const to = pageAt(book, pageKey(m.project))?.readTo;
    return !to || Date.parse(m.at) > Date.parse(to);
  });
}

/** The projects with new messages, then each page with a join that did not finish. A build of deleted
 * folders also gives a page with one mark for all of them a mark for each. */
function dueProjects(book: RuleBook, { messages, folders }: TypedHistory): Due[] {
  const due = new Map<string, Message[]>();
  for (const message of messages) {
    const key = pageKey(message.project);
    const mine = due.get(key);
    if (mine === undefined) due.set(key, [message]);
    else mine.push(message);
  }
  for (const [key, page] of Object.entries(book.pages)) {
    const oneMark = page.deletedReadTo !== undefined && page.deletedRead === undefined;
    if (!due.has(key) && (isUnjoined(page) || (oneMark && folders.length > 0))) due.set(key, []);
  }
  return [...due];
}

/** `book` with the page of one project, each new line of it under a number that was never used. */
function withPage(book: RuleBook, key: string, page: RulePage): RuleBook {
  const old = linesOf([pageAt(book, key)]);
  const lines = withNumbers(page.page?.lines ?? [], old, book.nextLine);
  const nextLine = Math.max(book.nextLine, ...lines.map((l) => l.n + 1));
  const numbered = page.page === null ? page : { ...page, page: { ...page.page, lines } };
  return { ...book, nextLine, pages: { ...book.pages, [key]: numbered } };
}

/** After each project is read: the read time moves, and each page gets the date of this build. */
function finished(book: RuleBook, messages: readonly Message[], now: string): RuleBook {
  const pages = Object.entries(book.pages).map(([key, p]) => {
    const dated = p.page === null ? p : { ...p, page: { ...p.page, builtAt: now } };
    return [key, dated] as const;
  });
  return { ...book, pages: Object.fromEntries(pages), readTo: messages.at(-1)?.at ?? book.readTo };
}

type EachBuild = Omit<BuildInput, 'page' | 'messages' | 'save' | 'payer'>;

interface Pages {
  readonly globalRoot: string;
  readonly book: RuleBook;
  readonly due: readonly Due[];
  readonly command: string;
}

/** One build for each project, so no model call holds the words of two. */
async function buildPages(pages: Pages, each: EachBuild): Promise<RuleBook> {
  const { globalRoot, due, command } = pages;
  let { book } = pages;
  for (const [index, [key, messages]] of due.entries()) {
    if (due.length > 1) say(`\n${pageName(key)}`);
    const result = await buildRulePage({
      ...each,
      page: pageAt(book, key) ?? null,
      messages,
      save: (page) => {
        book = withPage(book, key, page);
        writeRuleBook(globalRoot, book);
      },
      ...(index === 0 && { payer: payer(command) }),
    });
    if (result.kind === 'stopped') {
      fail(
        `The build stopped: ${result.cause}. Finished parts are saved; ${command} goes on from there.`,
      );
    }
  }
  return book;
}

async function build(globalRoot: string, { dryRun, deletedFolders }: BuildFlags): Promise<void> {
  const command = `hippo rules build${deletedFolders ? ' --deleted-folders' : ''}`;
  const stored = storedBook(globalRoot) ?? NO_BOOK;
  const hookIsOn = sessionRulesHookIsOn();
  if (!hookIsOn) {
    say(
      'No session-start hook is set, so no session gets the page yet: run hippo hook install claude-code',
    );
  }
  const scanned = await scan(stored, deletedFolders);
  const messages = deletedFolders ? scanned.messages : notYetRead(stored, scanned.messages);
  const history = { ...scanned, messages };
  sayHistory(history, deletedFolders);
  const due = dueProjects(stored, history);
  if (due.length === 0) say('Nothing new to read.');
  const llm = (system: string): Llm => claudeCodeLlm({ system, cwd: globalRoot });
  const now = cliInfra().clock().toISOString();
  const book = await stoppable((signal) =>
    buildPages(
      { globalRoot, book: stored, due, command },
      {
        mark: deletedFolders ? 'deletedReadTo' : 'readTo',
        folders: history.folders,
        read: llm(READ_SYSTEM),
        join: llm(JOIN_SYSTEM),
        say,
        now,
        signal,
        dryRun,
      },
    ),
  );
  if (dryRun) return;
  // A build of deleted folders reads no live message, so the read time and the dates stay.
  const saved = deletedFolders ? book : finished(book, scanned.messages, now);
  writeRuleBook(globalRoot, saved);
  sayBuilt(
    saved,
    due.map(([key]) => key),
    hookIsOn,
  );
}

/** The form the words name, or null when they are none of the four. */
function wordsOf(
  args: readonly string[],
): { sub: 'show' | 'build' | 'forget' } | { sub: 'drop'; n: number } | null {
  const [sub, word, ...rest] = args;
  if (sub === undefined) return { sub: 'show' };
  if (rest.length > 0) return null;
  if (sub === 'drop') {
    return word !== undefined && /^\d+$/.test(word) ? { sub, n: Number(word) } : null;
  }
  return word === undefined && (sub === 'build' || sub === 'forget') ? { sub } : null;
}

function refuseWrongWords(args: readonly string[]): never {
  const hint =
    args[0] === 'forget' && args[1] !== undefined
      ? ` To remove one line: hippo rules drop ${args[1]}`
      : '';
  fail(`Nothing was changed. ${USAGE}${hint}`);
}

export async function handleRules({ tenantId, args, flags }: CommandContext): Promise<void> {
  const words = wordsOf(args) ?? refuseWrongWords(args);
  const globalRoot = cliGlobalRoot();
  const dryRun = boolFlag(flags, 'dry-run');
  const deletedFolders = boolFlag(flags, 'deleted-folders');
  const all = boolFlag(flags, 'all');
  if (all && words.sub !== 'show') {
    printError(`--all goes with hippo rules only. Nothing was changed. ${USAGE}`);
    throw new CliExit(2);
  }
  if (deletedFolders && words.sub !== 'build') {
    printError(`--deleted-folders goes with hippo rules build only. Nothing was changed. ${USAGE}`);
    throw new CliExit(2);
  }
  if (envReadOnly() && words.sub !== 'show' && !dryRun) fail(READ_ONLY_REFUSAL);
  // The file belongs to the person of this computer account, so no tenant or settings check stops it.
  if (words.sub === 'forget') return forget(globalRoot);
  refuseNoPage(tenantId);
  if (words.sub === 'show') return show(globalRoot, all);
  if (words.sub === 'drop') return drop(globalRoot, words.n);
  refuseBuild(globalRoot);
  const run = (): Promise<void> => build(globalRoot, { dryRun, deletedFolders });
  return dryRun ? run() : locked(globalRoot, run);
}
