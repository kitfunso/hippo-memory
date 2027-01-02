// `hippo session-rules`: the SessionStart hook that sends the rule page and the rules the person
// taught, and reminds them when the page is old.
import { inGlobalStore, projectNames, type ProjectRef } from '../../base/scope/project-identity.js';
import { errorClassFields, errorFields, errorMessage, log } from '../../base/util/log.js';
import { DEFAULT_TENANT_ID } from '../../base/util/tenant.js';
import { estimateTokens } from '../../base/util/token-text.js';
import { daysBetween } from '../../base/memory/memory-facts.js';
import { linesFor, linesIn, PAGE_TOKENS, pageText } from '../../domain/rule-page/page.js';
import { isSharedStore, loadConfig } from '../../host/config-file.js';
import { isGlobalStoreRoot, isInitialized } from '../../host/project-identity.js';
import { readRulePage } from '../../infra/rule-page-file.js';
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
  readonly reminder?: string;
}

const NO_PAGE: SessionPage = { text: '', lines: 0 };

/** `ownRoot` is the folder's own store, which can hold settings and no database. */
function sessionPage(ctx: CliContext, ownRoot: string, current: ProjectRef): SessionPage {
  const file = readRulePage(cliGlobalRoot());
  if (file.kind === 'none') return NO_PAGE;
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
  if (file.kind !== 'page' || file.page.page === null) return NO_PAGE;
  const text = pageText(linesFor(file.page, inGlobalStore(current)), PAGE_TOKENS);
  const lines = linesIn(text);
  const days = Math.floor(daysBetween(file.page.page.builtAt, ctx.infra.clock().getTime()));
  const { capture, pinnedInject } = loadConfig(cliGlobalRoot());
  // `rules build` is refused with either switch off, so nothing asks for one.
  if (days < REMIND_DAYS || !capture.userMessages || !pinnedInject.enabled) {
    return { text, lines };
  }
  return {
    text,
    lines,
    reminder: `hippo: your rule page is ${days} days old. Refresh it: hippo rules build`,
  };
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

function printHookOutput(text: string, reminder: string | undefined): void {
  const output: HookOutput = {};
  if (reminder !== undefined) output.systemMessage = reminder;
  if (text !== '') {
    output.hookSpecificOutput = { hookEventName: 'SessionStart', additionalContext: text };
  }
  process.stdout.write(JSON.stringify(output));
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
  const page = sessionPage(ctx, ownRoot, current);
  const rules = await personRules(ctx, { currentProject: current, currentSessionId });
  // A store with hundreds of rules would fill the first context, so the newest that fit are sent.
  const now = ctx.infra.clock();
  let kept = newestWithin(rules, sessionRulesBudgetOf(ctx.config.pinnedInject), (e) =>
    printedTokens(ruleLine(e, now)),
  );
  const privacy = isInitialized(hippoRoot) ? await privacyLine(hippoRoot) : '';
  const room = page.text === '' ? Infinity : CONTEXT_CHARS - page.text.length - privacy.length - 4;
  while (kept.length > 0 && rulesText(kept, rules.length, now).length > room) kept = kept.slice(1);
  const text = [page.text, rulesText(kept, rules.length, now), privacy]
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
