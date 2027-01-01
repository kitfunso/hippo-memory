// `hippo session-rules`: the SessionStart hook that sends the rule page and the rules the person
// taught, and tells them when the pages need a build.
import { inGlobalStore, type ProjectRef } from '../../base/scope/project-identity.js';
import { errorClassFields, errorMessage, log } from '../../base/util/log.js';
import { DEFAULT_TENANT_ID } from '../../base/util/tenant.js';
import { estimateTokens } from '../../base/util/token-text.js';
import { daysBetween } from '../../base/memory/memory-facts.js';
import { isBuilt, latest, linesOf, pagesFor, type RuleBook } from '../../domain/rule-page/book.js';
import { linesIn, PAGE_TOKENS, pageText } from '../../domain/rule-page/page.js';
import { isSharedStore, loadConfig } from '../../host/config-file.js';
import { isInitialized } from '../../host/project-identity.js';
import { hasOldPage, readRuleBook } from '../../infra/rule-page-file.js';
import { userRulesGet } from '../../api/index.js';
import { printedTokens, userRuleLine, userRuleLines } from '../../api/context/context-render.js';
import { newestWithin, sessionRulesBudgetOf } from '../../domain/context/select-policy.js';
import { bookTokenUse } from '../../api/ledger-db.js';
import { cliApiContext, cliHookRequest, cliLedgerReach, type CliContext } from './api-context.js';
import { cliGlobalRoot } from './cli-global.js';
import { resolveContextSession } from './context.js';
import type { CommandContext } from './flag-values.js';
import { hookStoreRoot, inPilotHoldout } from './hook-runtime.js';
import { readHookStdin } from './stdin.js';
import { workingFolder } from './shared.js';

// Claude Code cuts a longer additionalContext.
const CONTEXT_CHARS = 10_000;
// Claude Code deletes session files after 30 days, so a page needs a build before that.
const REMIND_DAYS = 14;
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

interface SessionPage {
  readonly text: string;
  readonly lines: number;
  readonly reminder?: string | undefined;
}

const NO_PAGE: SessionPage = { text: '', lines: 0 };

/** The one line for the person: build the new pages after the update, or the pages are old. */
function reminderFor(
  book: RuleBook | null,
  notice: string | null,
  now: number,
): string | undefined {
  const { capture, pinnedInject } = loadConfig(cliGlobalRoot());
  // `rules build` is refused with either switch off, so nothing asks for one.
  if (!capture.userMessages || !pinnedInject.enabled) return undefined;
  if (notice !== null) return `hippo: ${notice}`;
  // The first build can stop part way, and its pages get old too.
  const built =
    book?.builtAt ?? latest(Object.values(book?.pages ?? {}).map((p) => p.page?.builtAt));
  if (built === null) return undefined;
  const days = Math.floor(daysBetween(built, now));
  if (days < REMIND_DAYS) return undefined;
  return `hippo: your rule page is ${days} days old. Refresh it: hippo rules build`;
}

/** `ownRoot` is the folder's own store, which can hold settings and no database. */
function sessionPage(ctx: CliContext, ownRoot: string, current: ProjectRef): SessionPage {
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
  const reminder = reminderFor(book, notice, ctx.infra.clock().getTime());
  return { text, lines: linesIn(text), reminder };
}

/** The typed rules as text: `kept` of `total`, with a line for the rest. */
function typedText(kept: Parameters<typeof userRuleLines>[0], total: number): string {
  const left = total - kept.length;
  const counted = `${left}${kept.length > 0 ? ' more' : ''} ${left === 1 ? 'rule is' : 'rules are'}`;
  const lines = [
    ...userRuleLines(kept),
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

function printHookOutput(text: string, reminder: string | undefined): void {
  const output: HookOutput = {};
  if (reminder !== undefined) output.systemMessage = reminder;
  if (text !== '') {
    output.hookSpecificOutput = { hookEventName: 'SessionStart', additionalContext: text };
  }
  process.stdout.write(JSON.stringify(output));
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
  const page = sessionPage(ctx, ownRoot, current);
  const rules = await userRulesGet(ctx, { currentProject: current, currentSessionId });
  // A store with hundreds of rules would fill the first context, so the newest that fit are sent.
  let kept = newestWithin(rules, sessionRulesBudgetOf(ctx.config.pinnedInject), (e) =>
    printedTokens(userRuleLine(e)),
  );
  const lastCheck = page.text === '' ? '' : LAST_CHECK;
  const room =
    page.text === '' ? Infinity : CONTEXT_CHARS - page.text.length - lastCheck.length - 4;
  while (kept.length > 0 && typedText(kept, rules.length).length > room) kept = kept.slice(1);
  const text = [page.text, typedText(kept, rules.length), lastCheck]
    .filter((part) => part !== '')
    .join('\n\n');
  if (text === '' && page.reminder === undefined) return;

  printHookOutput(text, page.reminder);
  if (text === '') return;
  await bookTokenUse(
    {
      tenantId,
      sessionId: ledgerSessionId,
      surface: 'session_start',
      event: 'inject',
      items: page.lines + kept.length,
      tokens: estimateTokens(text),
    },
    cliLedgerReach(hippoRoot),
  );
}

export async function handleSessionRules({ hippoRoot, tenantId }: CommandContext): Promise<void> {
  const { text: stdinText } = await readHookStdin();
  await cliHookRequest(() => printSessionRules(hippoRoot, tenantId, stdinText));
}
