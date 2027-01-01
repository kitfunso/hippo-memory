// `hippo rules`: show the rule page, build it from the messages you typed, drop a line, or delete it.
import { READ_ONLY_REFUSAL } from '../../base/errors/read-only.js';
import type { Llm } from '../../base/ports/llm.js';
import { envAnthropicApiKey, envReadOnly } from '../../base/util/env.js';
import { errorMessage } from '../../base/util/log.js';
import { estimateTokens } from '../../base/util/token-text.js';
import { buildRulePage } from '../../domain/rule-page/build.js';
import {
  dropLine,
  joinMark,
  JOIN_SYSTEM,
  linesIn,
  PAGE_TOKENS,
  pageText,
  READ_SYSTEM,
  type Line,
  type RulePage,
} from '../../domain/rule-page/page.js';
import { loadConfig } from '../../host/config-file.js';
import { tryReadJsonFile } from '../../host/json-file.js';
import { resolveCommand } from '../../host/spawn-argv.js';
import { claudeCodeLlm } from '../../infra/claude-code-llm.js';
import {
  deleteRulePage,
  readRulePage,
  takeRulePageLock,
  writeRulePage,
} from '../../infra/rule-page-file.js';
import { typedHistory, type LeftOutReason, type TypedHistory } from '../capture/typed-history.js';
import { hippoPluginIsOn, resolveJsonHookPaths } from '../hooks-install/json-hooks.js';
import { cliInfra } from './api-context.js';
import { cliGlobalRoot } from './cli-global.js';
import { CliExit, fail } from './exit.js';
import { boolFlag, type CommandContext } from './flag-values.js';
import { printError } from './output.js';
import { noPageReason } from './session-rules.js';

const USAGE =
  'Usage: hippo rules | hippo rules build [--deleted-folders] [--dry-run] | ' +
  'hippo rules drop <n> | hippo rules forget';
const NO_PAGE = 'No page yet: hippo rules build';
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

/** The page on file, or null when there is none. */
function storedPage(globalRoot: string): RulePage | null {
  const file = readRulePage(globalRoot);
  if (file.kind === 'unreadable') {
    fail(`Cannot read ${file.path}. Delete it with: hippo rules forget`);
  }
  return file.kind === 'page' ? file.page : null;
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

function show(globalRoot: string): void {
  const stored = storedPage(globalRoot);
  if (stored === null) return say(NO_PAGE);
  const { page } = stored;
  if (page === null) return say(UNFINISHED);
  if (page.lines.length === 0) say('No lasting rules found.');
  else {
    say(`Your rules    ${count(page.lines.length, 'line')}, made ${shortDay(page.builtAt)}`);
    sayLines(page.lines);
  }
  if (page.joinedTo !== joinMark(stored)) say('The last build did not finish.');
}

async function drop(globalRoot: string, n: number): Promise<void> {
  await locked(globalRoot, () => {
    const stored = storedPage(globalRoot);
    if (stored === null) fail(NO_PAGE);
    if (stored.page === null) fail(UNFINISHED);
    const line = stored.page.lines.find((l) => l.n === n);
    if (line === undefined) {
      fail(`There is no line ${n} on the page. hippo rules shows the numbers.`);
    }
    writeRulePage(globalRoot, dropLine(stored, n, cliInfra().clock().toISOString()));
    say(`Removed: ${line.text}`);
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

async function scan(stored: RulePage | null, deletedFolders: boolean): Promise<TypedHistory> {
  const since = stored?.[deletedFolders ? 'deletedReadTo' : 'readTo'] ?? null;
  say('Looking through your Claude Code sessions.');
  let last = performance.now();
  const onProgress = (done: number, of: number): void => {
    if (performance.now() - last < PROGRESS_MS) return;
    last = performance.now();
    say(`Read ${done.toLocaleString('en-US')} of ${count(of, 'session file')}.`);
  };
  return typedHistory(since, { deletedFolders, read: stored?.deletedRead, onProgress });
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

function sayBuilt(page: RulePage, hookIsOn: boolean): void {
  const lines = page.page?.lines ?? [];
  if (lines.length === 0) return say('No lasting rules found.');
  const tokens = estimateTokens(pageText(lines, Number.MAX_SAFE_INTEGER));
  say(`Your rules    ${count(lines.length, 'line')}, ${count(tokens, 'token')}`);
  sayLines(lines);
  if (hookIsOn) say('New sessions start with this page.');
  say(`Wrong line? hippo rules drop ${lines[lines.length - 1].n}`);
}

interface BuildFlags {
  readonly dryRun: boolean;
  readonly deletedFolders: boolean;
}

/** Brings the Stop entry of the rule checks up to date after a command that changed the page. */
async function syncChecks(before: ReadonlySet<string>, mayRemove: boolean): Promise<void> {
  // Loaded here, so that `hippo rules` alone starts no slower.
  const { syncAfter } = await import('./guard-hook.js');
  await syncAfter(before, mayRemove);
}

async function checkIds(): Promise<ReadonlySet<string>> {
  const { liveCheckIds } = await import('./guard-hook.js');
  return liveCheckIds();
}

async function build(globalRoot: string, { dryRun, deletedFolders }: BuildFlags): Promise<void> {
  const mark = deletedFolders ? 'deletedReadTo' : 'readTo';
  const command = `hippo rules build${deletedFolders ? ' --deleted-folders' : ''}`;
  const stored = storedPage(globalRoot);
  const hookIsOn = sessionRulesHookIsOn();
  if (!hookIsOn) {
    say(
      'No session-start hook is set, so no session gets the page yet: run hippo hook install claude-code',
    );
  }
  const history = await scan(stored, deletedFolders);
  sayHistory(history, deletedFolders);
  const llm = (system: string): Llm => claudeCodeLlm({ system, cwd: globalRoot });
  const before = await checkIds();
  const result = await stoppable((signal) =>
    buildRulePage({
      page: stored,
      messages: history.messages,
      mark,
      folders: history.folders,
      read: llm(READ_SYSTEM),
      join: llm(JOIN_SYSTEM),
      save: (page) => writeRulePage(globalRoot, page),
      say,
      now: cliInfra().clock().toISOString(),
      signal,
      payer: payer(command),
      dryRun,
    }),
  );
  if (result.kind === 'stopped') {
    fail(
      `The build stopped: ${result.cause}. Finished parts are saved; ${command} goes on from there.`,
    );
  }
  if (dryRun) return;
  sayBuilt(result.page, hookIsOn);
  await syncChecks(before, false);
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
  if (deletedFolders && words.sub !== 'build') {
    printError(`--deleted-folders goes with hippo rules build only. Nothing was changed. ${USAGE}`);
    throw new CliExit(2);
  }
  if (envReadOnly() && words.sub !== 'show' && !dryRun) fail(READ_ONLY_REFUSAL);
  // The file belongs to the person of this computer account, so no tenant or settings check stops it.
  if (words.sub === 'forget') {
    await forget(globalRoot);
    return syncChecks(new Set(), true);
  }
  refuseNoPage(tenantId);
  if (words.sub === 'show') return show(globalRoot);
  if (words.sub === 'drop') {
    const before = await checkIds();
    await drop(globalRoot, words.n);
    return syncChecks(before, true);
  }
  refuseBuild(globalRoot);
  const run = (): Promise<void> => build(globalRoot, { dryRun, deletedFolders });
  return dryRun ? run() : locked(globalRoot, run);
}
