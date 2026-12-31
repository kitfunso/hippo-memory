import { BadRequestError } from '../../base/errors/api-errors.js';
import type { ContextWith, EntryContext } from '../../api/types.js';
import { COMPACTION_ITEM_MAX_CHARS } from '../../base/util/compaction-items.js';
import { scrubCompactionItems } from './compaction-record.js';
import { log } from '../../base/util/log.js';
import type { CallerProject } from '../../api/prompt-hook.js';
import { assertRequestId, assertTrigger, bindCaller, callerInHoldout } from './caller-session.js';
import { withEntryInfra } from '../entry-infra.js';
import { itemScopes } from '../../api/personal-items.js';

export interface CallerItemsRequest {
  readonly sessionId: string;
  readonly project: CallerProject;
  readonly trigger: string | null;
  /** The "Memories for hippo" list the caller parsed from its compact summary. */
  readonly items: readonly string[];
  readonly requestId: string;
  /** When the chat began (ISO). Unset, a text with the words of a deleted note is never saved. */
  readonly chatStartedAt?: string;
}

export interface CallerItemsResult {
  readonly written: number;
  /** How many of `written` went to the caller's own memories, when any did. */
  readonly personal?: number;
  /** True when there were items and what the session read kept them from being saved. */
  readonly withheld?: true;
}

/**
 * Busy rejects, for the server's 503: the retry carries the same request id, so nothing is spooled
 * or deferred here.
 */
export async function saveCompactionItemsForCaller(
  given: EntryContext<ContextWith<'compactions' | 'sessions'>>,
  req: CallerItemsRequest,
): Promise<CallerItemsResult> {
  const ctx = withEntryInfra(given);
  assertTrigger(req.trigger);
  assertRequestId(req.requestId);
  if (req.items.some((item) => item.length > COMPACTION_ITEM_MAX_CHARS)) {
    throw new BadRequestError(`items: each at most ${COMPACTION_ITEM_MAX_CHARS} characters`);
  }
  const key = await bindCaller(ctx, req.sessionId, req.project);
  if (await callerInHoldout(ctx, req.sessionId)) return { written: 0 };
  const items = scrubCompactionItems(req.items);
  const { save, scope, personal, unsaved = [] } = await itemScopes(ctx, req, items);
  if (!save) return req.items.length > 0 ? { written: 0, withheld: true } : { written: 0 };
  const apart = new Set([...(personal?.items ?? []), ...unsaved]);
  const {
    written,
    notes,
    personal: kept = 0,
  } = await ctx.store.compactions.saveCallerItems(ctx.tenantId, {
    sessionId: req.sessionId,
    trigger: req.trigger,
    requestId: req.requestId,
    project: req.project.name,
    items: items.filter((item) => !apart.has(item)),
    scope,
    personal,
    owner: ctx.actor.subject,
    origins: key.project,
    baseHalfLifeDays: ctx.config.defaultHalfLifeDays,
    chatStartedAt: req.chatStartedAt,
  });
  for (const note of notes) log.info(`post-compact: ${note}`);
  return { written, ...(kept > 0 && { personal: kept }) };
}
