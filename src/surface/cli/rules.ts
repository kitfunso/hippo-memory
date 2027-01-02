// `hippo rules`: show the rule pages, build them from the messages you typed, drop a line, or delete them.
import { READ_ONLY_REFUSAL } from '../../base/errors/read-only.js';
import { inGlobalStore, projectId, type ProjectRef } from '../../base/scope/project-identity.js';
import { envAnthropicApiKey, envReadOnly } from '../../base/util/env.js';
import { errorMessage } from '../../base/util/log.js';
import { estimateTokens } from '../../base/util/token-text.js';
import {
  isBuilt,
  latest,
  linesOf,
  NO_BOOK,
  pageAt,
  pageKey,
  pagesFor,
  switchedOn,
  withFolderPages,
  withPage,
  type RuleBook,
} from '../../domain/rule-page/book.js';
import type { BuildInput } from '../../domain/rule-page/build.js';
import {
  dropLine,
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
  deleteRulePages,
  hasOldPage,
  LOCK_WAIT_MS,
  oldPagePath,
  readRuleBook,
  rulePagesPath,
  takeRulePageLock,
  writeRuleBook,
  type RulePageFile,
} from '../../infra/rule-page-file.js';
import { typedHistory, type LeftOutReason, type TypedHistory } from '../capture/typed-history.js';
import { hippoPluginIsOn, resolveJsonHookPaths } from '../hooks-install/json-hooks.js';
import { cliInfra } from './api-context.js';
import { cliGlobalRoot } from './cli-global.js';
import { CliExit, fail } from './exit.js';
import { boolFlag, type CommandContext } from './flag-values.js';
import { printError } from './output.js';
import { buildPages, payerNow, type Due, type TypedBuild } from './rules-auto.js';
import { FIRST_READ, noPageReason, oldPageNotice } from './session-rules.js';
import { workingFolder } from './shared.js';

const USAGE =
  'Usage: hippo rules [--all] | hippo rules build [--dry-run] | ' +
  'hippo rules drop <n> | hippo rules forget | hippo rules on | hippo rules off';
// The flag stays accepted, so a script that passes it does not fail.
const NO_DELETED_BUILD =
  'A rule now shows only in the project where you typed it, so a deleted folder has no page. Nothing was read.';
const NO_PAGE = 'No page yet: hippo rules build';
const NO_HOOK =
  'No session-start hook is set, so no session gets the page yet: run hippo hook install claude-code';
const START_IT = 'Start it: hippo rules on';
const NOT_A_PLAN =
  'Claude Code is not signed in with a Claude plan, so automatic stays off. ' +
  'hippo rules build works with your key.';
const NO_PLAN =
  'Automatic: off, because hippo found no login with a Claude plan. ' +
  'You can still build: hippo rules build';
const UNFINISHED = 'The build did not finish: run hippo rules build again';
const PROGRESS_MS = 3_000;
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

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

async function locked(
  globalRoot: string,
  run: () => void | Promise<void>,
  waitMs = LOCK_WAIT_MS,
): Promise<void> {
  const { file, take } = takeRulePageLock(globalRoot, waitMs);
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
  page.page === null || page.page.joinedTo !== page.readTo;

/** The pages of one project: its own, and those under the ids it had before. */
function showPages(pages: readonly RulePage[]): void {
  const made = latest(pages.map((p) => p.page?.builtAt));
  if (made === null) return say(UNFINISHED);
  const lines = linesOf(pages);
  if (lines.length === 0) say('No lasting rules found.');
  else sayLines(lines, `made ${shortDay(made)}`);
  const shown = pages.filter((p) => linesOf([p]).length > 0).length;
  if (shown > 1) {
    say(`These lines are from ${shown} pages, because this project has more than one name.`);
  }
  if (pages.some(isUnjoined)) say('The last build did not finish.');
}

function currentProject(): ProjectRef {
  const infra = cliInfra();
  return inGlobalStore(infra.machine.projectIdentity(workingFolder({ infra })));
}

/** The last line of `hippo rules`; none until hippo looked at automatic builds. */
function sayAuto(auto: RuleBook['auto']): void {
  if (auto === undefined) return;
  if (auto === 'told-next') return say('Automatic starts with your next chat.');
  if (auto === 'no-plan') return say(NO_PLAN);
  const on = switchedOn(auto);
  if (!on) return say(`Automatic: off. ${START_IT}`);
  const { stopped } = on;
  const why = stopped ? ` The last run stopped on ${shortDay(stopped.at)}: ${stopped.why}` : '';
  say(`Automatic: on. hippo changes the page after a chat.${why}`);
}

function show(globalRoot: string, all: boolean): void {
  const book = storedBook(globalRoot);
  showBook(globalRoot, book, all);
  sayAuto(book?.auto);
}

function showBook(globalRoot: string, book: RuleBook | null, all: boolean): void {
  const notice = oldPageNotice(globalRoot, book);
  if (notice !== null) say(notice);
  if (book === null || Object.keys(book.pages).length === 0) {
    return notice === null ? say(NO_PAGE) : undefined;
  }
  const mine = pagesFor(book, currentProject());
  if (mine.length === 0) say('No rules for this project yet.');
  else showPages(mine);
  const others = Object.entries(book.pages).filter(
    ([, page]) => !mine.includes(page) && (linesOf([page]).length > 0 || isUnjoined(page)),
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
    if (book === null || Object.keys(book.pages).length === 0) fail(NO_PAGE);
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

/** What `forget` leaves: the switch with no pages, and off for a file that hippo cannot read. */
function switchOnly(file: RulePageFile): RuleBook | undefined {
  if (file.kind === 'unreadable') return { ...NO_BOOK, auto: 'off' };
  const auto = file.kind === 'book' ? file.book.auto : undefined;
  if (auto === undefined) return undefined;
  const on = switchedOn(auto);
  if (!on) return { ...NO_BOOK, auto };
  // On from now, so no automatic build reads a forgotten message again.
  return { ...NO_BOOK, auto: { ...on, since: cliInfra().clock().toISOString() } };
}

async function forget(globalRoot: string): Promise<void> {
  await locked(globalRoot, () => {
    const file = readRuleBook(globalRoot);
    const { pages: found, old } = deleteRulePages(globalRoot, switchOnly(file));
    // The file can hold the switch alone.
    const pages = found && (file.kind !== 'book' || Object.keys(file.book.pages).length > 0);
    if (pages) say(`Deleted your rule pages and their notes: ${rulePagesPath(globalRoot)}`);
    if (old) say(`Deleted your old page: ${oldPagePath(globalRoot)}`);
    if (!pages && !old) say('No page yet, so nothing to delete.');
    if (file.kind === 'unreadable') say(`Automatic is off. ${START_IT}`);
  });
}

/** `hippo rules on`: the login that pays now is the one the person says yes to. */
async function turnOn(globalRoot: string): Promise<void> {
  // Asked before the lock: the answer can take 10 seconds, and a run waits only one.
  const who = await payerNow(globalRoot);
  if (who === 'none') fail(NOT_A_PLAN);
  await locked(globalRoot, () => {
    const book = storedBook(globalRoot) ?? NO_BOOK;
    const was = switchedOn(book.auto);
    const since = was?.since ?? cliInfra().clock().toISOString();
    const { anyLogin: _before, ...fields } = was ?? { since };
    const auto = who === 'plan' ? fields : { ...fields, anyLogin: true as const };
    writeRuleBook(globalRoot, { ...book, auto });
    say(was ? 'Automatic is on already.' : 'Automatic is on, from your next message.');
    if (!was && oldPageNotice(globalRoot, book) !== null) say(FIRST_READ);
    if (!sessionRulesHookIsOn()) say(NO_HOOK);
  });
}

async function turnOff(globalRoot: string): Promise<void> {
  await locked(globalRoot, () => {
    const book = storedBook(globalRoot) ?? NO_BOOK;
    writeRuleBook(globalRoot, { ...book, auto: 'off' });
    const kept = linesOf(Object.values(book.pages)).length > 0;
    say(`Automatic is off.${kept ? ' Your pages stay.' : ''}`);
  });
}

async function scan(book: RuleBook, say: TypedBuild['say']): Promise<TypedHistory> {
  say('Looking through your Claude Code sessions.');
  let last = performance.now();
  const onProgress = (done: number, of: number): void => {
    if (performance.now() - last < PROGRESS_MS) return;
    last = performance.now();
    say(`Read ${done.toLocaleString('en-US')} of ${count(of, 'session file')}.`);
  };
  const marks = (project: ProjectRef) =>
    pageAt(withFolderPages(book, project), pageKey(projectId(project)));
  return typedHistory(book.readTo, { marks, onProgress });
}

function sayHistory(history: TypedHistory, say: TypedBuild['say']): void {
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
  }
  for (const file of unreadFiles) say(`Cannot read a session file, so it is left out: ${file}`);
}

function payer(): string {
  const who = envAnthropicApiKey()
    ? 'ANTHROPIC_API_KEY is set: that key pays.'
    : 'Runs on your Claude plan or key, as Claude Code is set up.';
  return `${who} hippo rules build --dry-run stops before any call.`;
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
  for (const key of shown) {
    // A build reads every project, so a page without its name could be taken for this folder's.
    say(`\n${pageName(key)}`);
    const lines = linesOf([pageAt(book, key)]);
    const tokens = estimateTokens(pageText(lines, Number.MAX_SAFE_INTEGER));
    sayLines(lines, count(tokens, 'token'));
  }
  if (hookIsOn) say('New sessions start with the page of their project.');
  say(`Wrong line? hippo rules drop ${last.n}`);
}

/** The projects with new messages, then each page with a join that did not finish. */
function dueProjects(book: RuleBook, { messages }: TypedHistory): Due[] {
  const keys = new Set(messages.map((m) => pageKey(m.project)));
  const due = [...keys].map((key): Due => [
    key,
    messages.filter((m) => pageKey(m.project) === key),
  ]);
  for (const [key, page] of Object.entries(book.pages)) {
    if (!keys.has(key) && isUnjoined(page)) due.push([key, []]);
  }
  return due;
}

type EachBuild = Omit<BuildInput, 'page' | 'messages' | 'save' | 'payer'>;

/** With automatic on, the messages up to `readTo` count as read, so no run reads them again. */
function markRead(book: RuleBook, messages: readonly Message[], readTo: string | null): RuleBook {
  const on = switchedOn(book.auto);
  if (!on || readTo === null) return book;
  const [from, to] = [Date.parse(on.since), Date.parse(readTo)];
  const times = messages
    .map((m) => m.at)
    .filter((at) => Date.parse(at) > from && Date.parse(at) <= to);
  if (times.length === 0) return book;
  return { ...book, auto: { ...on, read: [...new Set([...(on.read ?? []), ...times])] } };
}

interface Typed extends Pick<TypedBuild, 'write' | 'stopped'> {
  readonly book: RuleBook;
  readonly due: readonly Due[];
}

/** The typed build of each project, then how far the whole book is read. */
async function buildTyped({ due, write, stopped, ...from }: Typed, each: EachBuild) {
  let { book } = from;
  const save = (next: RuleBook): boolean => {
    const saved = write(next);
    book = saved ?? book;
    return saved !== null;
  };
  await buildPages({
    due,
    input: ([key, messages], index) => {
      if (due.length > 1) each.say(`\n${pageName(key)} (${index + 1} of ${due.length})`);
      return {
        ...each,
        page: pageAt(book, key) ?? null,
        messages,
        save: (page) =>
          save(markRead(withPage(book, key, page), messages, page.readTo)) ? page : null,
        ...(index === 0 && { payer: payer() }),
      };
    },
    stopped,
    end: () => {
      if (each.dryRun) return;
      // Each project is read now, so the newest page says how far the book is read.
      const readTo = latest([book.readTo, ...Object.values(book.pages).map((p) => p.readTo)]);
      if (!save({ ...book, readTo, builtAt: each.now })) stopped('the pages changed meanwhile');
    },
  });
  return book;
}

interface EveryPage extends TypedBuild {
  /** Gives the model calls the signal that stops them; a run has none. */
  readonly around?: typeof stoppable;
  readonly dryRun?: boolean;
}

/** Reads the typed messages and builds the page of each project, for the command and for a run. */
export async function buildEveryPage(run: EveryPage) {
  const { stored, say, model, write, stopped, around, dryRun } = run;
  const history = await scan(stored, say);
  sayHistory(history, say);
  const from = [...history.projects].reduce(withFolderPages, stored);
  const due = dueProjects(from, history);
  // With nothing due, one page still goes to the builder, which says so.
  const work: Due[] = due.length > 0 ? due : [[Object.keys(from.pages)[0] ?? '', []]];
  const now = cliInfra().clock().toISOString();
  const everyProject = (signal?: AbortSignal) =>
    buildTyped(
      { book: from, due: work, write, stopped },
      { read: model(READ_SYSTEM), join: model(JOIN_SYSTEM), say, now, signal, dryRun },
    );
  return { book: await (around ? around(everyProject) : everyProject()), due };
}

async function build(globalRoot: string, dryRun: boolean): Promise<void> {
  const stored = storedBook(globalRoot) ?? NO_BOOK;
  const hookIsOn = sessionRulesHookIsOn();
  if (!hookIsOn) say(NO_HOOK);
  const { book, due } = await buildEveryPage({
    stored,
    say,
    around: stoppable,
    dryRun,
    model: (system) => claudeCodeLlm({ system, cwd: globalRoot }),
    write: (next) => {
      writeRuleBook(globalRoot, next);
      return next;
    },
    stopped: (cause) => {
      const next = 'Finished parts are saved; hippo rules build goes on from there.';
      fail(`The build stopped: ${cause}. ${next}`);
    },
  });
  if (dryRun) return;
  sayBuilt(
    book,
    due.map(([key]) => key),
    hookIsOn,
  );
  // Once: after the first finished build the old page needs no word.
  if (!isBuilt(stored) && hasOldPage(globalRoot)) {
    say(`Your old page stays in ${oldPagePath(globalRoot)}. hippo rules forget deletes it.`);
  }
}

const ONE_WORD = ['build', 'forget', 'on', 'off'] as const;

/** The form the words name, or null when they are none of them. */
function wordsOf(
  args: readonly string[],
): { sub: 'show' | (typeof ONE_WORD)[number] } | { sub: 'drop'; n: number } | null {
  const [sub, word, ...rest] = args;
  if (sub === undefined) return { sub: 'show' };
  if (rest.length > 0) return null;
  if (sub === 'drop') {
    return word !== undefined && /^\d+$/.test(word) ? { sub, n: Number(word) } : null;
  }
  const one = ONE_WORD.find((name) => name === sub);
  return word === undefined && one !== undefined ? { sub: one } : null;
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
  if (deletedFolders) return say(NO_DELETED_BUILD);
  if (envReadOnly() && words.sub !== 'show' && !dryRun) fail(READ_ONLY_REFUSAL);
  // The file belongs to the person of this computer account, so no tenant or settings check stops it.
  if (words.sub === 'forget') return forget(globalRoot);
  if (words.sub === 'off') return turnOff(globalRoot);
  refuseNoPage(tenantId);
  if (words.sub === 'show') return show(globalRoot, all);
  if (words.sub === 'drop') return drop(globalRoot, words.n);
  refuseBuild(globalRoot);
  if (words.sub === 'on') return turnOn(globalRoot);
  const run = (): Promise<void> => build(globalRoot, dryRun);
  // A second build is told at once.
  return dryRun ? run() : locked(globalRoot, run, 0);
}
