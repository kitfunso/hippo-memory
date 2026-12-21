// The card board's MCP tools: list the open cards and comment on one. The board is the operator's
// global store, the one `hippo card --global` and `hippo dashboard --global` use.

import { NotFoundError } from '../../base/errors/api-errors.js';
import {
  COMMENT_MAX,
  cleanCommentText,
  commentTextOrNull,
  withCommentActivity,
  type CardStatus,
} from '../../base/records/card.js';
import { keysetPages } from '../../api/pages.js';
import type { KeysetPosition } from '../../base/util/keyset.js';
import { truncateWithEllipsis } from '../../base/util/ellipsize.js';
import { MAX_ID_LEN, MAX_LIST_LIMIT, MAX_SHORT_FIELD_LEN } from '../../base/util/limits.js';
import { mcpActor, type BoardToolCall, type McpCaller } from './protocol.js';
import { numberArg, optionalStringArg, stringArg } from './tool-args.js';

export const DEFAULT_CARD_LIST_LIMIT = 20;
const AUTHOR_FALLBACK = 'agent';
const TITLE_CHARS = 120;
const CLOSED: ReadonlySet<CardStatus> = new Set(['done', 'shelved']);

/** The newer of a card's own change and its newest comment, as ISO stamps that sort as text. */
function activityOf(card: { updatedAt: string; lastCommentAt: string | null }): string {
  return card.lastCommentAt !== null && card.lastCommentAt > card.updatedAt
    ? card.lastCommentAt
    : card.updatedAt;
}

/** A title on one line, so one card stays one line of the list. */
function flatTitle(title: string): string {
  return truncateWithEllipsis(cleanCommentText(title).replace(/\s+/g, ' ').trim(), TITLE_CHARS);
}

// SHORTCUT: reads the tenant's whole board each call; push the open filter into the store query if
// a board passes a few thousand cards.
export async function runCardListTool({ args, board, tenantId }: BoardToolCall): Promise<string> {
  const repo = optionalStringArg(args, 'repo', MAX_ID_LEN);
  const limit = numberArg(args, 'limit') ?? DEFAULT_CARD_LIST_LIMIT;
  const read = (after?: KeysetPosition) =>
    board.cards.list(tenantId, { limit: MAX_LIST_LIMIT, after });
  const open = [];
  for await (const page of keysetPages(read)) {
    for (const card of page.cards.map(withCommentActivity)) {
      if (!CLOSED.has(card.status) && (repo === undefined || card.repo === repo)) open.push(card);
    }
  }
  if (open.length === 0) return 'No open cards.';
  open.sort((a, b) => activityOf(b).localeCompare(activityOf(a)) || b.id.localeCompare(a.id));
  const lines = open.slice(0, limit).map((card) => {
    const count = `${card.commentCount} comment${card.commentCount === 1 ? '' : 's'}`;
    const last = `last comment ${card.lastCommentAt ?? 'none'}`;
    return `${card.id} | ${card.status} | ${card.repo ?? '-'} | ${flatTitle(card.title)} | ${count} | ${last}`;
  });
  return [`Open cards (${lines.length} of ${open.length}, newest activity first):`, ...lines].join(
    '\n',
  );
}

function cleanName(name: string | undefined): string {
  return cleanCommentText(name ?? '')
    .trim()
    .slice(0, MAX_ID_LEN);
}

/** The runtime that speaks: the `author` argument, else the client's name from `initialize`. */
function authorOf(args: BoardToolCall['args'], ctx: McpCaller): string {
  return (
    cleanName(optionalStringArg(args, 'author', MAX_ID_LEN)) ||
    cleanName(ctx.clientName) ||
    AUTHOR_FALLBACK
  );
}

export async function runCardCommentTool({
  args,
  ctx,
  board,
  tenantId,
}: BoardToolCall): Promise<string> {
  const cardId = stringArg(args, 'card_id', MAX_ID_LEN).trim();
  if (!cardId) return 'Required: card_id and body.';
  const body = commentTextOrNull(stringArg(args, 'body', MAX_SHORT_FIELD_LEN));
  if (body === null) {
    return `Not posted: body must be 1 to ${COMMENT_MAX} UTF-16 units once control characters are removed.`;
  }
  const author = authorOf(args, ctx);
  try {
    const actor = mcpActor(ctx).subject;
    const comment = await board.cards.comment(tenantId, cardId, author, body, actor);
    return `Posted comment ${comment.id} on card ${cardId} as ${author}.`;
  } catch (err) {
    // An unknown card and another tenant's card answer alike.
    if (err instanceof NotFoundError) {
      return `No card found with id ${truncateWithEllipsis(cardId, 64)}.`;
    }
    throw err;
  }
}
