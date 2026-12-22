import { setTimeout as sleep } from 'node:timers/promises';
import { slackApiGet } from './web-client.js';
import { scopeFromChannel } from './scope.js';
import { isJsonObject, isJsonString, type JsonValue } from '../../../base/util/json.js';
import { checkHeaderSafe } from '../../../base/util/net.js';

/** A private channel the token's app is in, with the scope its captures carry. */
export interface SlackPrivateChannel {
  readonly id: string;
  readonly name: string;
  readonly scope: string;
}

/** One account of the workspace, as Slack describes it. */
export interface SlackAccount {
  readonly id: string;
  readonly kind: 'member' | 'external' | 'bot' | 'deleted';
  /** undefined when Slack sent none, as it does for a token with no users:read.email. */
  readonly email: string | undefined;
  /** undefined when Slack does not say; do not read that as confirmed. */
  readonly emailConfirmed: boolean | undefined;
}

/** The workspace's id and each of its accounts. */
export interface SlackAccounts {
  readonly teamId: string;
  readonly accounts: readonly SlackAccount[];
}

/** Reads who is in a workspace. Each call gives the whole list or rejects. */
export interface SlackAccessReader {
  privateChannels(): Promise<readonly SlackPrivateChannel[]>;
  channelMembers(channelId: string): Promise<readonly string[]>;
  accounts(): Promise<SlackAccounts>;
}

/** What a caller may replace or add: the transport, the wait between calls and a way to stop. */
export interface SlackAccessDeps {
  readonly fetchImpl?: typeof fetch;
  readonly pause?: (ms: number) => Promise<void>;
  readonly signal?: AbortSignal;
}

type Reply = { [key: string]: JsonValue };
type Call = (method: string, query: URLSearchParams) => Promise<Reply>;

const MAX_RETRY_WAIT_MS = 60_000;
// Each wait keeps a method under the rate Slack gives it.
const PAUSE_MS = new Map([
  ['users.list', 3100],
  ['users.conversations', 1300],
  ['conversations.members', 650],
]);

function pacedCall(token: string, deps: SlackAccessDeps): Call {
  const { fetchImpl, signal } = deps;
  const pause = deps.pause ?? ((ms: number) => sleep(ms, undefined, { signal }));
  return async (method, query) => {
    const opts = { fetchImpl, signal, maxDelayMs: MAX_RETRY_WAIT_MS };
    const body = await slackApiGet(token, method, query, opts);
    const wait = PAUSE_MS.get(method);
    if (wait !== undefined) await pause(wait);
    return body;
  };
}

function nextCursor(meta: JsonValue | undefined, method: string): string {
  if (meta === undefined || meta === null) return '';
  const cursor = isJsonObject(meta) ? meta.next_cursor : meta;
  if (cursor === undefined || cursor === null) return '';
  if (!isJsonString(cursor)) throw new Error(`slack: ${method} gave a cursor that is not text`);
  return cursor;
}

async function allPages(
  call: Call,
  method: string,
  key: string,
  params: Readonly<Record<string, string>>,
): Promise<JsonValue[]> {
  const items: JsonValue[] = [];
  const seen = new Set<string>();
  let cursor = '';
  do {
    const query = new URLSearchParams({ ...params, limit: '200' });
    if (cursor !== '') query.set('cursor', cursor);
    const body = await call(method, query);
    const page = body[key];
    if (!Array.isArray(page)) throw new Error(`slack: ${method} gave no ${key} list`);
    items.push(...page);
    cursor = nextCursor(body.response_metadata, method);
    if (seen.has(cursor)) throw new Error(`slack: ${method} gave the same page twice`);
    if (cursor !== '') seen.add(cursor);
  } while (cursor !== '');
  return items;
}

function channelOf(item: JsonValue): SlackPrivateChannel {
  if (!isJsonObject(item) || !isJsonString(item.id)) {
    throw new Error('slack: users.conversations gave a channel with no id');
  }
  const { id, name } = item;
  const scope = scopeFromChannel({ id, is_private: true });
  return { id, name: isJsonString(name) ? name : '', scope };
}

function memberOf(item: JsonValue): string {
  if (!isJsonString(item)) {
    throw new Error('slack: conversations.members gave a member that is not an id');
  }
  return item;
}

function kindOf(user: Reply, teamId: string): SlackAccount['kind'] {
  if (user.deleted === true) return 'deleted';
  // Slack sends is_bot: false for Slackbot.
  if (user.is_bot === true || user.id === 'USLACKBOT') return 'bot';
  return user.is_stranger === true || user.team_id !== teamId ? 'external' : 'member';
}

function accountOf(user: JsonValue, teamId: string): SlackAccount {
  if (!isJsonObject(user) || !isJsonString(user.id)) {
    throw new Error('slack: users.list gave an account with no id');
  }
  const email = isJsonObject(user.profile) ? user.profile.email : undefined;
  const confirmed = user.is_email_confirmed;
  return {
    id: user.id,
    kind: kindOf(user, teamId),
    email: isJsonString(email) && email !== '' ? email : undefined,
    emailConfirmed: confirmed === true || confirmed === false ? confirmed : undefined,
  };
}

/** Reads the private channels, their members and the accounts that `token` can see. */
export function slackAccessReader(token: string, deps: SlackAccessDeps = {}): SlackAccessReader {
  checkHeaderSafe('The Slack token', token);
  const call = pacedCall(token, deps);
  return {
    async privateChannels() {
      const params = { types: 'private_channel', exclude_archived: 'false' };
      const items = await allPages(call, 'users.conversations', 'channels', params);
      return items.map(channelOf);
    },
    async channelMembers(channelId) {
      const params = { channel: channelId };
      const items = await allPages(call, 'conversations.members', 'members', params);
      return items.map(memberOf);
    },
    async accounts() {
      const { team_id: teamId } = await call('auth.test', new URLSearchParams());
      if (!isJsonString(teamId)) throw new Error('slack: auth.test gave no team_id');
      const users = await allPages(call, 'users.list', 'members', {});
      return { teamId, accounts: users.map((user) => accountOf(user, teamId)) };
    },
  };
}
