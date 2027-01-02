// `hippo session-rules`: the SessionStart hook that sends the rule page and the rules the person
// taught, tells them when the pages need a build, and tells or asks them about automatic builds.
import { inGlobalStore, projectNames, type ProjectRef } from '../../base/scope/project-identity.js';
import { envClaudeEntrypoint, envReadOnly } from '../../base/util/env.js';
import { errorClassFields, errorFields, errorMessage, log } from '../../base/util/log.js';
import { DEFAULT_TENANT_ID } from '../../base/util/tenant.js';
import { estimateTokens } from '../../base/util/token-text.js';
import { daysBetween } from '../../base/memory/memory-facts.js';
import {
  isBuilt,
  latest,
  linesOf,
  pagesFor,
  switchedOn,
  type RuleBook,
} from '../../domain/rule-page/book.js';
import { linesIn, PAGE_TOKENS, pageText } from '../../domain/rule-page/page.js';
import { isSharedStore, loadConfig } from '../../host/config-file.js';
import { isGlobalStoreRoot, isInitialized } from '../../host/project-identity.js';
import { changeBook, hasOldPage, readRuleBook } from '../../infra/rule-page-file.js';
import { userRulesGet } from '../../api/index.js';
import { isAgentRule } from '../../base/memory/agent-words.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { readOnlyOf } from '../../api/types.js';
import { duplicateKey } from '../../base/util/same-text.js';
import {
  contextLine,
  printedTokens,
  userRuleLine,
  userRuleLines,
} from '../../api/context/context-render.js';
import { newestWithin, sessionRulesBudgetOf } from '../../domain/context/select-policy.js';
import { bookTokenUse } from '../../api/ledger-db.js';
import { cliApiContext, cliHookRequest, cliLedgerReach, type CliContext } from './api-context.js';
import { cliGlobalRoot } from './cli-global.js';
import { resolveContextSession } from './context.js';
import type { CommandContext } from './flag-values.js';
import { hookStoreRoot, inPilotHoldout } from './hook-runtime.js';
import { readHookStdin } from './stdin.js';
import { mergedInGit, workingFolder } from './shared.js';

// Claude Code cuts a longer additionalContext.
const CONTEXT_CHARS = 10_000;
// Claude Code deletes session files after 30 days, so a page needs a build before that.
const REMIND_DAYS = 14;
const TOLD =
  'hippo now builds your rule page by itself after a chat, from what you type. ' +
  'It uses a few small Sonnet calls on your Claude plan. Stop it: hippo rules off';
/** Said before the person agrees, when an old page makes the first run a large one. */
export const FIRST_READ = 'The first time it reads your last 30 days and uses more.';
const askText = (first: string): string =>
  'Ask the user one time, before you start on their request: "Shall hippo build your rule page ' +
  `by itself after a chat? It uses your Claude plan.${first}" On yes run: hippo rules on. ` +
  'On no, or with no answer, run nothing.';
const tellText = (told: string): string =>
  `Tell the user this one time, as the first line of your reply, word for word: "${told}"`;
/** Only the terminal draws a hook's line; the VS Code panel and the desktop app drop it. */
const drawsHookLines = (entrypoint = 'cli'): boolean => entrypoint === 'cli';
// It says "above", so it stands below the page and the typed rules.
const LAST_CHECK =
  'Before you finish, check your change and the commands you ran against each rule above, ' +
  'and do or fix what is missing.';
const OLD_PAGE_NOTICE =
  'each project now has a rule page of its own, and your old page is not used any more. ' +
  'Make the new pages once: hippo rules build';

/** What session start and `hippo rules` say until a typed build has made the new pages, else null. */
export const oldPageNotice = (globalRoot: string, book: RuleBook | null): string | null =>
  !isBuilt(book) && hasOldPage(globalRoot) ? OLD_PAGE_NOTICE : null;

/** Why this call may neither show nor build a rule page, or null. */
export function noPageReason(tenantId: string): string | null {
  if (tenantId !== DEFAULT_TENANT_ID) {
    return 'The rule page belongs to the default tenant, and HIPPO_TENANT names another one.';
  }
  try {
    return isSharedStore(cliGlobalRoot())
      ? 'Your global store is shared, so it has no rule page.'
      : null;
  } catch (error) {
    return errorMessage(error);
  }
}

/** A switch state that waits for a person's chat start. */
type Waiting = 'told-next' | 'ask-next';

interface SessionPage {
  readonly text: string;
  readonly lines: number;
  /** What the person reads, one line each. */
  readonly reminder?: string | undefined;
  /** The state that this start prints, so it can move on. */
  readonly waiting?: Waiting | undefined;
  /** What the agent asks or tells the person. */
  readonly ask?: string;
}

const NO_PAGE: SessionPage = { text: '', lines: 0 };

/** The state to print at this start: only a person's chat hears it, and only when it can move on. */
async function waitingState(auto: RuleBook['auto']): Promise<Waiting | undefined> {
  if ((auto !== 'told-next' && auto !== 'ask-next') || envReadOnly()) return undefined;
  // Loaded here, so a chat start with any other state does not pay for it.
  const { isScriptedClaude } = await import('../capture/transcript.js');
  return isScriptedClaude(envClaudeEntrypoint() ?? '') ? undefined : auto;
}

/** The line that asks for a new build of old pages. */
function staleLine(book: RuleBook | null, now: number): string | undefined {
  // The first build can stop part way, and its pages get old too.
  const built =
    book?.builtAt ?? latest(Object.values(book?.pages ?? {}).map((p) => p.page?.builtAt));
  if (built === null) return undefined;
  const days = Math.floor(daysBetween(built, now));
  if (days < REMIND_DAYS) return undefined;
  return `hippo: your rule page is ${days} days old. Refresh it: hippo rules build`;
}

/** The lines for the person, and the state they or the agent hear about. */
async function newsFor(
  book: RuleBook | null,
  notice: string | null,
  now: number,
): Promise<Pick<SessionPage, 'reminder' | 'waiting' | 'ask'>> {
  const { capture, pinnedInject } = loadConfig(cliGlobalRoot());
  // `rules build` is refused with either switch off, so nothing asks for one.
  if (!capture.userMessages || !pinnedInject.enabled) return {};
  const auto = book?.auto;
  const waiting = await waitingState(auto);
  // A person is asked for the typed command only when hippo does not build by itself.
  const on = switchedOn(auto);
  const asks = on ? on.stopped !== undefined : auto !== undefined && auto !== 'told-next';
  const age = notice === null ? staleLine(book, now) : `hippo: ${notice}`;
  const first = notice === null ? '' : ` ${FIRST_READ}`;
  const told = waiting === 'told-next' ? TOLD + first : undefined;
  const draws = drawsHookLines(envClaudeEntrypoint());
  const rows = [draws ? told : undefined, asks ? age : undefined].filter((r) => r !== undefined);
  return {
    reminder: rows.length > 0 ? rows.join('\n') : undefined,
    waiting,
    ...(waiting === 'ask-next' && { ask: askText(first) }),
    ...(told !== undefined && !draws && { ask: tellText(told) }),
  };
}

/** `ownRoot` is the folder's own store, which can hold settings and no database. */
async function sessionPage(
  ctx: CliContext,
  ownRoot: string,
  current: ProjectRef,
): Promise<SessionPage> {
  const file = readRuleBook(cliGlobalRoot());
  const book = file.kind === 'book' ? file.book : null;
  const notice = oldPageNotice(cliGlobalRoot(), book);
  if (file.kind === 'none' && notice === null) return NO_PAGE;
  if (noPageReason(ctx.tenantId) !== null) return NO_PAGE;
  if (!loadConfig(ownRoot).pinnedInject.enabled) return NO_PAGE;
  // A folder with no database of its own obeys the global switch too.
  if (!isInitialized(ownRoot) && !loadConfig(cliGlobalRoot()).pinnedInject.enabled) return NO_PAGE;
  if (file.kind === 'unreadable') {
    log.warn('session-rules: the rule page cannot be read', {
      ...errorClassFields(file.cause),
      path: file.path,
    });
  }
  if (file.kind === 'unreadable') return NO_PAGE;
  const lines = book === null ? [] : linesOf(pagesFor(book, inGlobalStore(current)));
  const text = pageText(lines, PAGE_TOKENS);
  const news = await newsFor(book, notice, ctx.infra.clock().getTime());
  return { text, lines: linesIn(text), ...news };
}

/** What the agent noted by itself reads as an old note, so it never passes for the person's rule. */
function ruleLine(rule: MemoryEntry, now: Date): string {
  if (!isAgentRule(rule)) return userRuleLine(rule);
  const item = { entry: rule, isGlobal: false };
  return contextLine({ item, framing: 'observe', showStrength: false, now, strengthPct: 0 });
}

/** The rules as text: `kept` of `total`, with a line for the rest. */
function rulesText(kept: readonly MemoryEntry[], total: number, now: Date): string {
  const noted = kept.filter(isAgentRule).map((rule) => ruleLine(rule, now));
  const left = total - kept.length;
  const counted = `${left}${kept.length > 0 ? ' more' : ''} ${left === 1 ? 'rule is' : 'rules are'}`;
  const lines = [
    ...userRuleLines(kept.filter((rule) => !isAgentRule(rule))),
    ...(noted.length > 0 ? ['## Rules your agent noted in this project', ...noted, ''] : []),
    ...(left > 0 ? [`(${counted} not shown. hippo recall finds them.)`] : []),
  ];
  return lines.join('\n').trim();
}

interface HookOutput {
  systemMessage?: string;
  hookSpecificOutput?: {
    readonly hookEventName: 'SessionStart';
    readonly additionalContext: string;
  };
}

/** Resolves when stdout has the text: true unless the write failed. */
function printHookOutput(text: string, reminder: string | undefined): Promise<boolean> {
  const output: HookOutput = {};
  if (reminder !== undefined) output.systemMessage = reminder;
  if (text !== '') {
    output.hookSpecificOutput = { hookEventName: 'SessionStart', additionalContext: text };
  }
  return new Promise((resolve) => {
    process.stdout.write(JSON.stringify(output), (error) => resolve(!error));
  });
}

/** Moves the printed state on, if it still is the state; else the next start prints again. */
function moveOn(printed: Waiting, now: string): void {
  try {
    const auto = printed === 'told-next' ? { since: now } : ('off' as const);
    // No wait: a person waits on this hook.
    changeBook(cliGlobalRoot(), (book) => (book.auto === printed ? { ...book, auto } : null), 0);
  } catch (error) {
    log.debug('session-rules: the switch was not saved', errorClassFields(error));
  }
}

interface AgentTextParts {
  readonly page: SessionPage;
  readonly rules: readonly MemoryEntry[];
  readonly privacy: string;
  readonly budget: number;
  readonly now: Date;
}

/** The hook's text for the agent: the page, the newest rules that fit, the line about privacy, the
 * last check, the question. */
function agentText({ page, rules, privacy, budget, now }: AgentTextParts) {
  const ask = page.ask ?? '';
  const lastCheck = page.text === '' ? '' : LAST_CHECK;
  const join = (parts: readonly string[]): string =>
    parts.filter((part) => part !== '').join('\n\n');
  // A store with hundreds of rules would fill the first context, so the newest that fit are sent.
  let kept = newestWithin(rules, budget, (e) => printedTokens(ruleLine(e, now)));
  const fixed = join([page.text, privacy, lastCheck, ask]);
  const room = page.text === '' && ask === '' ? Infinity : CONTEXT_CHARS - fixed.length - 2;
  while (kept.length > 0 && rulesText(kept, rules.length, now).length > room) kept = kept.slice(1);
  return {
    text: join([page.text, rulesText(kept, rules.length, now), privacy, lastCheck, ask]),
    kept: kept.length,
  };
}

/** The person's rules, oldest first, then those of this project that the home store keeps for this
 * person alone; what the agent noted there goes first. A full block drops from the front. */
async function personRules(
  ctx: CliContext,
  opts: { readonly currentProject: ProjectRef; readonly currentSessionId: string | undefined },
): Promise<MemoryEntry[]> {
  const rules = await userRulesGet(ctx, opts);
  const home = cliGlobalRoot();
  if (!ctx.config.sharedStore || !isInitialized(home) || isSharedStore(home)) return rules;
  const names = projectNames(inGlobalStore(opts.currentProject));
  const own = await userRulesGet(cliApiContext(home, ctx.tenantId), { ...opts, agentRules: true });
  const mine = own.filter((rule) => names.includes(rule.originProject ?? ''));
  const typed = [...rules, ...mine.filter((rule) => !isAgentRule(rule))];
  const said = new Set(typed.map((rule) => duplicateKey(rule.content)));
  const noted = mine.filter((rule) => isAgentRule(rule) && !said.has(duplicateKey(rule.content)));
  return [...noted, ...typed];
}

/** Reads in the rules that a git pull brought, so this chat has them. Only the folder's own store:
 * the global one and a shared one are not a team's copy in git. A fault never stops the rules. */
async function readPulledRules(ctx: CliContext, ownRoot: string): Promise<void> {
  try {
    if (!isInitialized(ownRoot) || isGlobalStoreRoot(ownRoot)) return;
    if (isSharedStore(ownRoot) || readOnlyOf(ctx)) return;
    // Loaded only here, so `hippo rules`, which shares this file, starts without it.
    const { loadPulledNotes } = await import('../../api/store-init.js');
    await loadPulledNotes(ctx, () => mergedInGit(ownRoot));
  } catch (error) {
    log.warn(
      `session-rules: pulled memory files not read in: ${errorMessage(error)}`,
      errorFields(error),
    );
  }
}

/** A project's store can be shared later, so only a home store of one person needs no line. Loaded
 * here, so `hippo rules`, which shares this file, starts without it. */
async function privacyLine(hippoRoot: string): Promise<string> {
  const { othersCanRead, PRIVACY_LINE } = await import('./private-store.js');
  return !isGlobalStoreRoot(hippoRoot) || othersCanRead(hippoRoot) ? PRIVACY_LINE : '';
}

async function printSessionRules(
  ownRoot: string,
  tenantId: string,
  stdinText: string | undefined,
): Promise<void> {
  // Fires in every folder, so it never requires init: a folder with no store reads the global one.
  const hippoRoot = hookStoreRoot(ownRoot);
  const { currentSessionId, ledgerSessionId, payloadSessionId } = resolveContextSession(stdinText);
  // Booked at the first hook call, as the prompt hook books it, so the holdout sees no rules.
  const held = await inPilotHoldout(hippoRoot, tenantId, currentSessionId, {
    write: payloadSessionId !== undefined,
  });
  if (held) return;

  const ctx = cliApiContext(hippoRoot, tenantId);
  const current = ctx.infra.machine.projectIdentity(workingFolder(ctx));
  await readPulledRules(ctx, ownRoot);
  const page = await sessionPage(ctx, ownRoot, current);
  const { text, kept } = agentText({
    page,
    rules: await personRules(ctx, { currentProject: current, currentSessionId }),
    privacy: isInitialized(hippoRoot) ? await privacyLine(hippoRoot) : '',
    budget: sessionRulesBudgetOf(ctx.config.pinnedInject),
    now: ctx.infra.clock(),
  });
  if (text === '' && page.reminder === undefined) return;

  const printed = await printHookOutput(text, page.reminder);
  // Only after the print, so a state never moves on for words that nobody got.
  if (printed && page.waiting) moveOn(page.waiting, ctx.infra.clock().toISOString());
  if (text === '') return;
  await bookTokenUse(
    {
      tenantId,
      sessionId: ledgerSessionId,
      surface: 'session_start',
      event: 'inject',
      items: page.lines + kept,
      tokens: estimateTokens(text),
    },
    cliLedgerReach(hippoRoot),
  );
}

export async function handleSessionRules({ hippoRoot, tenantId }: CommandContext): Promise<void> {
  const { text: stdinText } = await readHookStdin();
  await cliHookRequest(() => printSessionRules(hippoRoot, tenantId, stdinText));
}
