import type { ConnectorRememberOptions } from '../../../api/index.js';
import { MIN_CONTENT_CHARS } from '../../../base/memory/entry.js';
import { isStringValue } from '../../../base/session/capture-contract.js';
import { messageRef } from './ref.js';
import { scopeFromChannel, type ChannelMeta } from './scope.js';
import type { SlackMessageEvent } from './types.js';

export interface TransformInput {
  teamId: string;
  channel: ChannelMeta;
  message: SlackMessageEvent;
}

/** A message's text as its author typed it: Slack sends `&`, `<` and `>` escaped, and no other character. */
export const plainText = (text: string): string =>
  text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&').trim();

/** Whether a text is long enough to store as a memory. */
export const hasBody = (text: string): boolean => plainText(text).length >= MIN_CONTENT_CHARS;

// The subtypes that carry a person's or a bot's words; Slack writes the rest about the channel itself.
const SPOKEN_SUBTYPES: ReadonlySet<string | undefined> = new Set([
  undefined,
  'thread_broadcast',
  'file_share',
  'me_message',
  'bot_message',
]);

/** A Slack `ts`, seconds with a fraction, as an ISO date. */
function slackTime(ts: string | undefined): string | undefined {
  const at = new Date(Number(ts) * 1000);
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
}

// In a channel shared with another company, a message with no known own author waits for review.
function outsideTeamHold(
  channel: ChannelMeta,
  message: SlackMessageEvent,
  ownTeam: string,
): ConnectorRememberOptions['hold'] {
  if (channel.is_ext_shared !== true) return undefined;
  const team = message.user_team ?? message.source_team ?? message.team;
  if (team === ownTeam) return undefined;
  return {
    reason: `outside-author:${isStringValue(team) && /^[A-Z0-9]{1,20}$/.test(team) ? team : 'unknown'}`,
  };
}

/**
 * Convert a SlackMessageEvent into RememberOptions; returns null for a line Slack writes about the channel and for a
 * message with no usable body, so the caller marks it seen and skips it. artifact_ref MUST be
 * `slack://${teamId}/${channelId}/${ts}` (deletion looks it up); owner is never null: `user:<id>`,
 * `bot:<bot_id>`, else `bot:unknown`.
 */
export function messageToRememberOpts(input: TransformInput): ConnectorRememberOptions | null {
  if (!SPOKEN_SUBTYPES.has(input.message.subtype)) return null;
  const sent = input.message.text;
  if (!sent || !hasBody(sent)) return null;
  const artifactRef = messageRef(input.teamId, input.channel.id, input.message.ts);
  const owner = input.message.user
    ? `user:${input.message.user}`
    : input.message.bot_id
      ? `bot:${input.message.bot_id}`
      : 'bot:unknown';
  const tags = [
    'source:slack',
    `channel:${input.channel.id}`,
    ...(input.message.user ? [`user:${input.message.user}`] : []),
    ...(input.message.bot_id ? [`bot:${input.message.bot_id}`] : []),
    ...(input.message.thread_ts ? [`thread:${input.message.thread_ts}`] : []),
  ];
  const opts: ConnectorRememberOptions = {
    content: plainText(sent),
    kind: 'raw',
    scope: scopeFromChannel(input.channel),
    artifactRef,
    owner,
    tags,
    sourceDates: {
      written: slackTime(input.message.ts),
      changed: slackTime(input.message.edited?.ts),
    },
  };
  const hold = outsideTeamHold(input.channel, input.message, input.teamId);
  if (hold) opts.hold = hold;
  return opts;
}
