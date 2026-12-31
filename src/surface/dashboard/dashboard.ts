import type * as http from 'node:http';
import type { DashboardContext, DashboardRouteRequest } from '../server/dashboard-types.js';
import { readBody, sendJson } from '../http/http-util.js';
import { MAX_BODY_BYTES, MAX_LIST_LIMIT } from '../../base/util/limits.js';
import { COMMENT_MAX, withCommentActivity } from '../../base/records/card.js';
import { encodeCursor, parseCursor } from '../../api/cursor.js';
import * as api from '../../api/index.js';
import { keysetPage } from '../../base/util/keyset.js';
import {
  answerAsk,
  commentOnCard,
  forgetMemory,
  markWrong,
  pinMemory,
  decideHeld,
  type HeldVerb,
  resolveOpenConflict,
  type ActionResult,
} from './dashboard-actions.js';
import {
  CARD_ID,
  parseActionBody,
  parseConflictId,
  parseLessonsQuery,
  parseMemoryId,
  parseMemoryQuery,
  parseSearchText,
  type ActionBody,
} from './dashboard-params.js';

const BODY_MAX_BYTES = 4096;
// A client may send each UTF-16 unit as a 6-byte \uXXXX escape; the rest is room for the JSON and trimmed spaces.
const COMMENT_BODY_MAX_BYTES = 6 * COMMENT_MAX + 1024;
const JSON_CONTENT_TYPE = /^application\/json\s*(;|$)/i;
// The comment author, and the answer's, when no Tailscale login signed the request in.
const DASHBOARD_AUTHOR = 'dashboard';

type Params = Record<string, string>;

function sendOrNotFound<T extends object>(res: http.ServerResponse, body: T | null): void {
  if (body === null) sendJson(res, 404, { error: 'Not found' });
  else sendJson(res, 200, body);
}

/** The Refresh button's flag: take a new snapshot id now, not when the clock says. */
const freshOf = (r: DashboardRouteRequest): boolean => r.query.get('fresh') === '1';

export async function overviewRoute(r: DashboardRouteRequest): Promise<void> {
  sendOrNotFound(r.res, await r.reader.overview(freshOf(r)));
}

export async function projectRoute(r: DashboardRouteRequest, { key }: Params): Promise<void> {
  sendOrNotFound(r.res, await r.reader.project(key!, freshOf(r)));
}

export async function memoryPageRoute(r: DashboardRouteRequest, { key }: Params): Promise<void> {
  const query = parseMemoryQuery(r.query);
  sendOrNotFound(r.res, await r.reader.memories(key!, query, freshOf(r)));
}

export async function lessonsRoute(r: DashboardRouteRequest): Promise<void> {
  sendJson(r.res, 200, await r.reader.lessons(parseLessonsQuery(r.query), freshOf(r)));
}

export async function memoryRoute(r: DashboardRouteRequest, { id }: Params): Promise<void> {
  sendOrNotFound(r.res, await r.reader.memory(parseMemoryId(id!), freshOf(r)));
}

export async function searchRoute(r: DashboardRouteRequest): Promise<void> {
  sendOrNotFound(r.res, await r.reader.search(parseSearchText(r.query), freshOf(r)));
}

// next_cursor rides only a page with more after it, so a board that fits one page gets its old
// reply byte for byte.
export async function cardsRoute(r: DashboardRouteRequest): Promise<void> {
  const after = parseCursor(r.query.get('cursor'), 'string', 'string');
  const page = await r.ctx.store.cards.list(r.ctx.tenantId, { limit: MAX_LIST_LIMIT, after });
  const cards = page.cards.map(withCommentActivity);
  sendJson(
    r.res,
    200,
    page.next === null ? { cards } : { cards, next_cursor: encodeCursor(page.next) },
  );
}

export async function cardRoute(r: DashboardRouteRequest, { id }: Params): Promise<void> {
  // The Board has always answered 404, not 400, for an id that does not fit the pattern.
  sendOrNotFound(
    r.res,
    CARD_ID.test(id!) ? await r.ctx.store.cards.detail(r.ctx.tenantId, id!) : null,
  );
}

// The whole text of each item: the page decides on it, so a preview is not enough.
export async function reviewRoute(r: DashboardRouteRequest): Promise<void> {
  const after = parseCursor(r.query.get('cursor'), 'string', 'string');
  const page = keysetPage(
    await api.quarantineList(r.ctx, {
      fullText: true,
      limit: MAX_LIST_LIMIT + 1,
      shown: MAX_LIST_LIMIT,
      after,
    }),
    MAX_LIST_LIMIT,
    (item) => ({ key: item.quarantinedAt, id: item.id }),
  );
  const { rows: items, next } = page;
  sendJson(r.res, 200, next === null ? { items } : { items, next_cursor: encodeCursor(next) });
}

function heldRoute(
  r: DashboardRouteRequest,
  id: string,
  verb: HeldVerb,
  maxBytes?: number,
): Promise<void> {
  return runAction(r, (ctx, body) => decideHeld(ctx, id, verb, body), maxBytes);
}

export function approveRoute(r: DashboardRouteRequest, { id }: Params): Promise<void> {
  return heldRoute(r, id!, 'approve');
}

export function rejectRoute(r: DashboardRouteRequest, { id }: Params): Promise<void> {
  return heldRoute(r, id!, 'reject');
}

// A new text gets the cap that POST /v1/quarantine/:id/edit has.
export function editRoute(r: DashboardRouteRequest, { id }: Params): Promise<void> {
  return heldRoute(r, id!, 'edit', MAX_BODY_BYTES);
}

export function mergeRoute(r: DashboardRouteRequest, { id }: Params): Promise<void> {
  return heldRoute(r, id!, 'merge', MAX_BODY_BYTES);
}

type Action = (ctx: DashboardContext, body: ActionBody) => Promise<ActionResult>;

// Nothing runs until the content type and the body pass; a committed write then moves the snapshot
// id before the reply.
async function runAction(
  r: DashboardRouteRequest,
  action: Action,
  maxBytes = BODY_MAX_BYTES,
): Promise<void> {
  const { req, res } = r;
  if (!JSON_CONTENT_TYPE.test(req.headers['content-type'] ?? '')) {
    sendJson(res, 415, { error: 'Content-Type must be application/json' });
    req.resume();
    return;
  }
  const text = await readBody(req, { maxBytes, deadlineMs: r.bodyDeadlineMs });
  const result = await action(r.ctx, parseActionBody(text.trim()));
  const touched = result.changed || result.entry !== undefined;
  const detail = touched ? await r.reader.written(result.changed, result.entry) : null;
  sendJson(res, result.status, detail ?? result.body);
}

export function pinRoute(r: DashboardRouteRequest, { id }: Params): Promise<void> {
  return runAction(r, (ctx, body) => pinMemory(ctx, id!, body));
}

export function wrongRoute(r: DashboardRouteRequest, { id }: Params): Promise<void> {
  return runAction(r, (ctx) => markWrong(ctx, id!));
}

export function forgetRoute(r: DashboardRouteRequest, { id }: Params): Promise<void> {
  return runAction(r, (ctx) => forgetMemory(ctx, id!));
}

export function commentRoute(r: DashboardRouteRequest, { id }: Params): Promise<void> {
  const author = r.login ?? DASHBOARD_AUTHOR;
  return runAction(
    r,
    (ctx, body) => commentOnCard(ctx, { cardId: id!, author, body }),
    COMMENT_BODY_MAX_BYTES,
  );
}

// The lane's own read, apart from GET /api/cards, so the CLI, MCP and the card watch never see asks.
export async function asksRoute(r: DashboardRouteRequest): Promise<void> {
  const asks = await r.ctx.store.asks.listOpen(r.ctx.tenantId, { limit: MAX_LIST_LIMIT });
  sendJson(r.res, 200, { asks });
}

export function answerRoute(r: DashboardRouteRequest, { id }: Params): Promise<void> {
  const by = r.login ?? DASHBOARD_AUTHOR;
  return runAction(r, (ctx, body) => answerAsk(ctx, { askId: id!, by, body }));
}

export function resolveRoute(r: DashboardRouteRequest, { id }: Params): Promise<void> {
  return runAction(r, (ctx, body) => resolveOpenConflict(ctx, parseConflictId(id!), body));
}
