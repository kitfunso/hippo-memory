import timers from 'node:timers/promises';
import { fetchWithRetry, isRetryableStatus } from '../../../infra/http-retry.js';
import type {
  SlackChannelLookup,
  SlackHistoryFetcher,
  SlackHistoryPage,
  SlackRepliesFetcher,
} from './backfill.js';
import type { SlackMessageEvent } from './types.js';
import { readCappedJson } from '../../../base/util/capped-json.js';
import { errorMessage } from '../../../base/util/log.js';
import { type JsonValue, isJsonObject, isJsonString } from '../../../base/util/json.js';

const SLACK_TIMEOUT_MS = 30_000;
// A page is at most 200 messages, each up to 40,000 characters at 4 bytes, carried once as text and
// once as rich-text blocks.
const SLACK_MAX_REPLY_BYTES = 64 * 1024 * 1024;

function isSlackMessage(m: JsonValue): m is { [key: string]: JsonValue } & SlackMessageEvent {
  return isJsonObject(m) && m.type === 'message' && isJsonString(m.ts);
}

async function readSlackReply(r: Response, url: URL): Promise<{ [key: string]: JsonValue }> {
  const where = `slack: HTTP ${r.status} on ${url.pathname}`;
  let body: JsonValue;
  try {
    body = await readCappedJson(r, SLACK_MAX_REPLY_BYTES);
  } catch (err) {
    throw new Error(`${where}: ${errorMessage(err)}`, { cause: err });
  }
  if (!isJsonObject(body)) throw new Error(`${where}: the reply is not a JSON object`);
  if (body.messages !== undefined && !Array.isArray(body.messages)) {
    throw new Error(`${where}: \`messages\` is not an array`);
  }
  return body;
}

/** Slack answered `ok: false`: `code` is its error, `needed` the scope it names. */
export class SlackApiError extends Error {
  readonly code: string;
  readonly needed: string | undefined;

  constructor(code: string, needed: string | undefined) {
    super(`slack: ${code}${needed === undefined ? '' : ` (needs ${needed})`}`);
    this.name = 'SlackApiError';
    this.code = code;
    this.needed = needed;
  }
}

/** One Web API GET: rejects unless Slack answers `ok: true`. */
export async function slackApiGet(
  token: string,
  method: string,
  query: URLSearchParams,
  opts: { fetchImpl?: typeof fetch; signal?: AbortSignal; maxDelayMs?: number } = {},
): Promise<{ [key: string]: JsonValue }> {
  const url = new URL(`https://slack.com/api/${method}`);
  url.search = query.toString();
  const r = await fetchWithRetry(
    url,
    { method: 'GET', headers: { authorization: `Bearer ${token}` }, signal: opts.signal },
    {
      timeoutMs: SLACK_TIMEOUT_MS,
      fetchFn: opts.fetchImpl,
      maxDelayMs: opts.maxDelayMs,
    },
  );
  if (isRetryableStatus(r.status)) {
    throw new Error(`slack: still rate-limited or unavailable (HTTP ${r.status})`);
  }
  const body = await readSlackReply(r, url);
  if (body.ok !== true) {
    const code = isJsonString(body.error) ? body.error : 'unknown error';
    throw new SlackApiError(code, isJsonString(body.needed) ? body.needed : undefined);
  }
  return body;
}

/** The workspace the token belongs to. */
export async function slackOwnTeam(token: string, fetchImpl?: typeof fetch): Promise<string> {
  const body = await slackApiGet(token, 'auth.test', new URLSearchParams(), { fetchImpl });
  if (!isJsonString(body.team_id)) throw new Error('slack: auth.test reply has no team_id');
  return body.team_id;
}

/** What a caller may replace or add: the transport, the wait between calls and a way to stop. */
export interface SlackCallDeps {
  readonly fetchImpl?: typeof fetch;
  readonly pause?: (ms: number) => Promise<void>;
  readonly signal?: AbortSignal;
}

const MAX_RETRY_WAIT_MS = 60_000;
// Each wait keeps a method under the rate Slack gives it.
const PAUSE_MS = new Map([
  ['users.list', 3100],
  ['users.conversations', 1300],
  ['conversations.members', 650],
  ['conversations.history', 1300],
  ['conversations.replies', 1300],
]);

/** `slackApiGet` that waits out a rate limit and pauses after each call of a limited method. */
export function pacedCall(token: string, deps: SlackCallDeps) {
  const { fetchImpl, signal } = deps;
  const pause = deps.pause ?? ((ms: number) => timers.setTimeout(ms, undefined, { signal }));
  return async (method: string, query: URLSearchParams) => {
    const opts = { fetchImpl, signal, maxDelayMs: MAX_RETRY_WAIT_MS };
    const wait = PAUSE_MS.get(method);
    // A refused call counts against the rate too.
    return slackApiGet(token, method, query, opts).finally(async () => {
      if (wait !== undefined) await pause(wait);
    });
  };
}

/** One page of a method that answers `messages`. */
async function messagePage(
  call: ReturnType<typeof pacedCall>,
  method: string,
  query: URLSearchParams,
  channelId: string,
): Promise<SlackHistoryPage> {
  const body = await call(method, query);
  const messages: SlackMessageEvent[] = (Array.isArray(body.messages) ? body.messages : [])
    .filter(isSlackMessage)
    .map((m) => ({ ...m, channel: channelId }));
  const nextCursor = isJsonObject(body.response_metadata)
    ? body.response_metadata.next_cursor
    : undefined;
  return { messages, next_cursor: isJsonString(nextCursor) ? nextCursor : null };
}

export function slackHistoryFetcher(token: string, deps: SlackCallDeps = {}): SlackHistoryFetcher {
  const call = pacedCall(token, deps);
  return ({ channelId, cursor, oldest }) => {
    const query = new URLSearchParams({ channel: channelId, limit: '200' });
    if (cursor) query.set('cursor', cursor);
    if (oldest) query.set('oldest', oldest);
    return messagePage(call, 'conversations.history', query, channelId);
  };
}

export function slackRepliesFetcher(token: string, deps: SlackCallDeps = {}): SlackRepliesFetcher {
  const call = pacedCall(token, deps);
  return ({ channelId, ts, cursor }) => {
    const query = new URLSearchParams({ channel: channelId, ts, limit: '200' });
    if (cursor) query.set('cursor', cursor);
    return messagePage(call, 'conversations.replies', query, channelId);
  };
}

export function slackChannelLookup(token: string, fetchImpl?: typeof fetch): SlackChannelLookup {
  return async (channelId) => {
    const query = new URLSearchParams({ channel: channelId });
    const body = await slackApiGet(token, 'conversations.info', query, { fetchImpl });
    const ch = body.channel;
    if (!isJsonObject(ch)) throw new Error('slack: conversations.info reply has no channel object');
    return {
      id: channelId,
      is_private: ch.is_private !== false,
      is_im: ch.is_im === true,
      is_mpim: ch.is_mpim === true,
      is_ext_shared: ch.is_ext_shared === true,
    };
  };
}
