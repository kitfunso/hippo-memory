// `hippo session-rules`: the SessionStart hook that sends the rule page and the rules the person
// taught, and reminds them when the page is old.
import { inGlobalStore, type ProjectRef } from '../../base/scope/project-identity.js';
import { errorClassFields, errorMessage, log } from '../../base/util/log.js';
import { DEFAULT_TENANT_ID } from '../../base/util/tenant.js';
import { estimateTokens } from '../../base/util/token-text.js';
import { daysBetween } from '../../base/memory/memory-facts.js';
import {
  linesFor,
  linesIn,
  PAGE_TOKENS,
  pageText,
  type Line,
} from '../../domain/rule-page/page.js';
import { isSharedStore, loadConfig } from '../../host/config-file.js';
import { isInitialized } from '../../host/project-identity.js';
import { readRulePage, type RulePageFile } from '../../infra/rule-page-file.js';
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
  /** What the user sees, one line each; the agent does not get it. */
  readonly notices: readonly string[];
}

const NO_PAGE: SessionPage = { text: '', lines: 0, notices: [] };

/** The rule page file when this call may show its lines, else null. `ownRoot` is the folder's own
 * store, which can hold settings and no database. The rule checks ask under the same test. */
export function shownPage(tenantId: string, ownRoot: string): RulePageFile | null {
  const file = readRulePage(cliGlobalRoot());
  if (file.kind === 'none' || noPageReason(tenantId) !== null) return null;
  if (!loadConfig(ownRoot).pinnedInject.enabled) return null;
  // A folder with no database of its own obeys the global switch too.
  if (!isInitialized(ownRoot) && !loadConfig(cliGlobalRoot()).pinnedInject.enabled) return null;
  return file;
}

/** The line that names the new checks of these rules, when there are any. */
async function checkNotice(lines: readonly Line[], project: ProjectRef): Promise<string[]> {
  if (!lines.some((line) => line.check)) return [];
  // Loaded only with a check, so that a session start without one is no slower.
  const { untoldChecksLine } = await import('./guard-hook.js');
  return [untoldChecksLine((page) => linesFor(page, project))].filter((l) => l !== undefined);
}

async function sessionPage(
  ctx: CliContext,
  ownRoot: string,
  current: ProjectRef,
): Promise<SessionPage> {
  const file = shownPage(ctx.tenantId, ownRoot);
  if (file === null) return NO_PAGE;
  if (file.kind === 'unreadable') {
    log.warn('session-rules: the rule page cannot be read', {
      ...errorClassFields(file.cause),
      path: file.path,
    });
  }
  if (file.kind !== 'page' || file.page.page === null) return NO_PAGE;
  const project = inGlobalStore(current);
  const shown = linesFor(file.page, project);
  const text = pageText(shown, PAGE_TOKENS);
  const lines = linesIn(text);
  const notices = await checkNotice(shown, project);
  const days = Math.floor(daysBetween(file.page.page.builtAt, ctx.infra.clock().getTime()));
  const { capture, pinnedInject } = loadConfig(cliGlobalRoot());
  // `rules build` is refused with either switch off, so nothing asks for one.
  if (days < REMIND_DAYS || !capture.userMessages || !pinnedInject.enabled) {
    return { text, lines, notices };
  }
  const old = `hippo: your rule page is ${days} days old. Refresh it: hippo rules build`;
  return { text, lines, notices: [old, ...notices] };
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

function printHookOutput(text: string, notices: readonly string[]): void {
  const output: HookOutput = {};
  if (notices.length > 0) output.systemMessage = notices.join('\n');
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
  const page = await sessionPage(ctx, ownRoot, current);
  const rules = await userRulesGet(ctx, { currentProject: current, currentSessionId });
  // A store with hundreds of rules would fill the first context, so the newest that fit are sent.
  let kept = newestWithin(rules, sessionRulesBudgetOf(ctx.config.pinnedInject), (e) =>
    printedTokens(userRuleLine(e)),
  );
  const room = page.text === '' ? Infinity : CONTEXT_CHARS - page.text.length - 2;
  while (kept.length > 0 && typedText(kept, rules.length).length > room) kept = kept.slice(1);
  const text = [page.text, typedText(kept, rules.length)]
    .filter((part) => part !== '')
    .join('\n\n');
  if (text === '' && page.notices.length === 0) return;

  printHookOutput(text, page.notices);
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
