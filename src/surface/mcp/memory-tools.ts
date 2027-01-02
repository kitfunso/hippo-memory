// Write-side tool handlers: hippo_remember, hippo_outcome and hippo_learn.

import {
  remember as apiRemember,
  outcome as apiOutcome,
  learn as apiLearn,
  MCP_LEARN,
} from '../../api/index.js';
import {
  askedPrivate,
  isWithheld,
  notePrivateAsk,
  notePrivateRead,
  recentPrivateReads,
} from '../../api/private-reads.js';
import { admitProjectWrite } from '../../api/project-write-gate.js';
import { isRestrictedScope, personalScopeOf } from '../../base/scope/recall-scope.js';
import { isStringValue } from '../../base/session/capture-contract.js';
import { DAY_MS } from '../../base/util/time.js';
import { ERROR_TAG } from '../../base/memory/entry.js';
import { sharedStoreOf, type Context } from '../../api/types.js';
import { isGlobalStoreRoot } from '../../host/project-identity.js';
import { mcpApiContext, type GroupToolCall, type ToolCall } from './protocol.js';
import { keptShownIds } from '../../api/recall/last-recalled.js';
import { DEFAULT_LEARN_DAYS, MAX_CONTENT_LEN, MAX_ID_LEN } from '../../base/util/limits.js';
import { boolArg, numberArg, optionalStringArg, stringArg } from './tool-args.js';

/** An answer the agent must read and act on: the call did nothing. */
export class ToolRefusal extends Error {}

/** The scope hippo_remember sends on. It refuses a note whose readers nobody chose. */
async function chosenScope(
  ctx: Context,
  scope: string | undefined,
  personal: boolean,
  project: ToolCall['ctx']['project'],
): Promise<string | undefined> {
  if (!sharedStoreOf(ctx)) return undefined;
  // The api refuses any scope beside personal.
  if (personal) return scope;
  if (scope === 'open') return undefined;
  if (scope !== undefined && isWithheld(scope)) {
    throw new ToolRefusal(
      `Not saved. No one can recall a note in "${scope}". Choose another scope.`,
    );
  }
  if (scope !== undefined && isRestrictedScope(scope)) return scope;
  const home = await admitProjectWrite(ctx, project ?? null);
  const since = ctx.infra.clock().getTime() - DAY_MS;
  const { readAny, scopes } = await recentPrivateReads(ctx, since, home);
  if (scope === undefined && !readAny) return undefined;
  const where = scopes.length > 0 ? ` in ${scopes.join(', ')}` : '';
  const why =
    scope === undefined
      ? personalScopeOf(ctx.actor) === null
        ? `In the last 24 hours the person asked for privacy, or you may have seen restricted notes${where}. ` +
          'Ask them first.'
        : `You may have seen restricted notes${where} in the last 24 hours.`
      : `"${scope}" is not a restricted scope${home === null ? ', so everyone could read the note' : ''}.`;
  const open =
    home === null ? 'everyone who uses this store' : `the team of this project (${home})`;
  const lines = [
    `Not saved. ${why} Send it again with one of these:`,
    ...scopes.map((name) => `  scope: "${name}"   the people who can read it`),
    `  scope: "open"   ${open}`,
  ];
  throw new ToolRefusal(lines.join('\n'));
}

/** The agent heard the person ask for privacy, or hippo did in the last 24 hours. A scope that the
 * agent names is a choice, so a person who changes their mind can still share. */
async function staysPersonal(
  ctx: Context,
  personal: boolean,
  scope: string | undefined,
): Promise<{ personal: boolean; line: string }> {
  // With no note named, each automatic note of this chat stays with the person too.
  const own = personalScopeOf(ctx.actor);
  // A key of no person has no such scope, and its refused save still tells the wish.
  if (personal) await (own === null ? notePrivateAsk(ctx) : notePrivateRead(ctx, [{ scope: own }]));
  const since = ctx.infra.clock().getTime() - DAY_MS;
  if (personal || scope !== undefined || !(await askedPrivate(ctx, since))) {
    return { personal, line: '' };
  }
  return { personal: true, line: ASKED_LINE };
}

const ASKED_LINE =
  '\nSaved for this person only, because they asked for privacy in this chat, or here in the last 24 hours. ' +
  'Tell them: "saved for you only". To share it, send it again with scope: "open".';

interface ReadersChoice {
  readonly ctx: Context;
  readonly personal: boolean;
  readonly scope: string | undefined;
  readonly project: ToolCall['ctx']['project'];
  /** What the answer adds for the person. */
  readonly line: string;
  /** The chat whose later request for privacy takes the note back; none for a scope the agent named. */
  readonly sessionId?: string | undefined;
}

/** The home store for a note of a local store that is this person's alone, else undefined. */
async function homeChoice(
  { args, ctx }: ToolCall,
  apiCtx: Context,
  scope: string | undefined,
): Promise<ReadersChoice | undefined> {
  if (ctx.own === undefined) return undefined;
  const own = await ctx.own();
  const personal = boolArg(args, 'personal');
  if (personal) own.noteAsk();
  const since = apiCtx.infra.clock().getTime() - DAY_MS;
  if (!personal && (scope !== undefined || !own.asked(since))) return undefined;
  const place = own.place();
  if (isStringValue(place)) throw new ToolRefusal(`Not saved. ${place}`);
  // A folder that hippo has no name for gives none, and a blank one is refused.
  const project =
    place.project === '' ? undefined : { name: place.project, legacyName: place.project };
  const line = personal
    ? "\nSaved in this person's home store: nobody else can read it. " +
      'In this project, `hippo recall <words> --global` finds it.'
    : ASKED_LINE;
  const home = { ...place.ctx, actor: apiCtx.actor };
  return { ctx: home, personal: false, scope: undefined, project, line };
}

/** Which store takes the note, and who can recall it there. */
async function readersChoice(call: ToolCall): Promise<ReadersChoice> {
  const { args, ctx } = call;
  const asked = stringArg(args, 'scope', MAX_ID_LEN) || undefined;
  const apiCtx = mcpApiContext(ctx);
  const home = await homeChoice(call, apiCtx, asked);
  if (home !== undefined) return home;
  const { personal, line } = await staysPersonal(apiCtx, boolArg(args, 'personal'), asked);
  const scope = await chosenScope(apiCtx, asked, personal, ctx?.project);
  const sessionId = asked === undefined ? (await ctx.own?.())?.sessionId : undefined;
  return { ctx: apiCtx, personal, scope, project: ctx?.project, line, sessionId };
}

export async function runRememberTool(call: ToolCall): Promise<string> {
  const { args, ctx } = call;
  const text = stringArg(args, 'text', MAX_CONTENT_LEN);
  if (!text) return 'No text provided.';
  const tags: string[] = [];
  if (boolArg(args, 'error')) tags.push(ERROR_TAG);
  const tag = stringArg(args, 'tag', MAX_ID_LEN);
  if (tag) tags.push(tag);
  const { line, ...choice } = await readersChoice(call);
  // Route through api/index.ts so audit_log captures the caller identity like CLI/REST: the
  // auth-resolved ctx.actor under HTTP-MCP, 'mcp' for stdio. It also starts the root's auto-sleep
  // when one is due.
  const result = await apiRemember(choice.ctx, {
    content: text,
    leadIn: optionalStringArg(args, 'lead_in', MAX_CONTENT_LEN),
    tags,
    personal: choice.personal,
    scope: choice.scope,
    project: choice.project,
    local: { sourceSessionId: choice.sessionId },
  });

  const tagStr = result.tags.join(', ') || 'none';
  const warnings = (result.warnings ?? []).map((w) => `\nWarning: ${w}`).join('');
  if (result.quarantined) {
    const reason = result.quarantined.reason;
    return `Quarantined [${result.id}] for admin review (reason: ${reason}, tags: ${tagStr})${warnings}`;
  }
  const where = result.scope === undefined ? '' : `, scope: ${result.scope}`;
  const everywhere =
    ctx.stdio && line === '' && isGlobalStoreRoot(ctx.hippoRoot)
      ? '\nSaved in the global store, so every project sees it. ' +
        'For notes of one project, run `hippo init` in its folder.'
      : '';
  const saved = `Remembered [${result.id}] (half-life: ${result.halfLifeDays}d, tags: ${tagStr}${where})`;
  return `${saved}${line}${everywhere}${warnings}`;
}

export async function runOutcomeTool({ args, ctx }: ToolCall): Promise<string> {
  const good = boolArg(args, 'good');
  const apiCtx = mcpApiContext(ctx);
  const ids = keptShownIds(apiCtx);
  if (ids.length === 0) return 'No recent recalls to apply outcome to.';

  const { applied, refused } = await apiOutcome(apiCtx, ids, good);
  const refusedText = refused === undefined ? '' : `; the project write gate refused ${refused}`;
  return `Applied ${good ? 'positive' : 'negative'} outcome to ${applied} memories${refusedText}`;
}

export async function runLearnTool({
  args,
  ctx,
  api,
}: GroupToolCall<'lessonWrites' | 'vectors' | 'vectorWrites'>): Promise<string> {
  // 0 reads as unset, as it always has.
  const days = numberArg(args, 'days') || DEFAULT_LEARN_DAYS;
  // With no repoPath api learn reads the server's own folder, not a remote caller's, so it refuses
  // all but stdio and a host admin (mcpActor fails closed).
  const intoGlobal = isGlobalStoreRoot(ctx.hippoRoot);
  const result = await apiLearn(api, { days, profile: MCP_LEARN, intoGlobal });
  if (result.status === 'not-a-repo') return 'No git history found.';
  if (result.status === 'no-commits') {
    return 'No fix/revert/bug commits found in the specified period.';
  }
  const { added, skipped, rejected, lowInfo } = result;
  const rejectedSuffix = rejected > 0 ? `, ${rejected} rejected values skipped` : '';
  const lowInfoSuffix = lowInfo > 0 ? `, ${lowInfo} low-information subjects dropped` : '';
  return `Git learn: ${added} new, ${skipped} duplicates skipped${rejectedSuffix}${lowInfoSuffix} (scanned ${days} days)`;
}
