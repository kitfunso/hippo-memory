// `hippo rules`: show the rule pages, build them from the messages you typed, drop a line, or delete them.
import { READ_ONLY_REFUSAL } from '../../base/errors/read-only.js';
import type { Llm } from '../../base/ports/llm.js';
import { inGlobalStore, type ProjectRef } from '../../base/scope/project-identity.js';
import { envAnthropicApiKey, envReadOnly } from '../../base/util/env.js';
import { errorMessage } from '../../base/util/log.js';
import { estimateTokens } from '../../base/util/token-text.js';
import {
  latest,
  linesOf,
  pageAt,
  pageKey,
  pagesFor,
  withPage,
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
import { noPageReason, REBUILD_NOTICE } from './session-rules.js';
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
const shortDay = (iso: string): string =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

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

function sayLines(lines: readonly Line[], detail: string): void {
  say(`Your rules    ${count(lines.length, 'line')}, ${detail}`);
  for (const line of lines) say(`${String(line.n).padStart(3)}  ${line.text}`);
  const cut = lines.length - linesIn(pageText(lines, PAGE_TOKENS));
  if (cut > 0) {
    say(`Too long for one session start: it leaves out up to ${count(cut, 'line')} at the end.`);
  }
}

const pageName = (key: string): string => (key === '' ? 'Home and folders with no project' : key);
const isUnjoined = (page: RulePage): boolean =>
  page.page === null || page.page.joinedTo !== joinMark(page);

/** The pages of one project: its own, and those under the ids it had before. */
function showPages(pages: readonly RulePage[]): void {
  const made = latest(pages.map((p) => p.page?.builtAt));
  if (made === null) return say(UNFINISHED);
  const lines = linesOf(pages);
  if (lines.length === 0) say('No lasting rules found.');
  else sayLines(lines, `made ${shortDay(made)}`);
  if (pages.some(isUnjoined)) say('The last build did not finish.');
}

function currentProject(): ProjectRef {
  const infra = cliInfra();
  return inGlobalStore(infra.machine.projectIdentity(workingFolder({ infra })));
}

function show(globalRoot: string, all: boolean): void {
  const book = storedBook(globalRoot);
  if (book === null) return say(NO_PAGE);
  if (book.rebuild) say(REBUILD_NOTICE);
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
  const since = deletedFolders
    ? latest(Object.values(book.pages).map((p) => p.deletedReadTo))
    : book.readTo;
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
    keys.filter((key) => linesOf([pageAt(book, key)]).length > 0);
  const fresh = withLines(read);
  const shown = fresh.length > 0 ? fresh : withLines(Object.keys(book.pages));
  const last = linesOf(shown.map((key) => pageAt(book, key))).at(-1);
  if (last === undefined) return say('No lasting rules found.');
  // With pages of several projects, a page without its name could be taken for this project's.
  const many = Object.keys(book.pages).length > 1;
  for (const key of shown) {
    if (many) say(`\n${pageName(key)}`);
    const lines = linesOf([pageAt(book, key)]);
    const tokens = estimateTokens(pageText(lines, Number.MAX_SAFE_INTEGER));
    sayLines(lines, count(tokens, 'token'));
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

/** The projects with new messages, then each page with a join that did not finish. A build of deleted
 * folders also gives a page with one mark for all of them a mark for each. */
function dueProjects(book: RuleBook, { messages, folders }: TypedHistory): Due[] {
  const keys = new Set(messages.map((m) => pageKey(m.project)));
  const due = [...keys].map((key): Due => [
    key,
    messages.filter((m) => pageKey(m.project) === key),
  ]);
  for (const [key, page] of Object.entries(book.pages)) {
    const oneMark = page.deletedReadTo !== undefined && page.deletedRead === undefined;
    if (!keys.has(key) && (isUnjoined(page) || (oneMark && folders.length > 0))) {
      due.push([key, []]);
    }
  }
  return due;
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
  // A page first made from deleted folders takes the date of the last build: no live message was read.
  const built = latest(Object.values(book.pages).map((p) => p.page?.builtAt));
  for (const [index, [key, messages]] of due.entries()) {
    if (due.length > 1) say(`\n${pageName(key)} (${index + 1} of ${due.length})`);
    const result = await buildRulePage({
      ...each,
      page: pageAt(book, key) ?? null,
      messages,
      save: (page) => {
        book = withPage(book, key, page);
        writeRuleBook(globalRoot, book);
      },
      ...(index === 0 && { payer: payer(command) }),
      ...(each.mark === 'deletedReadTo' && !pageAt(book, key)?.page && { now: built ?? each.now }),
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
  const history = await scan(stored, deletedFolders);
  sayHistory(history, deletedFolders);
  const due = dueProjects(stored, history);
  // With nothing due, one page still goes to the builder, which says so and dates it.
  const work: Due[] = due.length > 0 ? due : [[Object.keys(stored.pages)[0] ?? '', []]];
  const llm = (system: string): Llm => claudeCodeLlm({ system, cwd: globalRoot });
  const now = cliInfra().clock().toISOString();
  let book = await stoppable((signal) =>
    buildPages(
      { globalRoot, book: stored, due: work, command },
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
  if (!deletedFolders) {
    // Each project is read now, so the newest page says how far the book is read.
    const readTo = latest([book.readTo, ...Object.values(book.pages).map((p) => p.readTo)]);
    book = { ...book, readTo, rebuild: undefined, readBefore: undefined };
    writeRuleBook(globalRoot, book);
  }
  sayBuilt(
    book,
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
