/** Slack Events API envelope shapes used by the ingestion connector.
 *  Spec: https://api.slack.com/events-api */

import {
  type JsonValue,
  isJsonString,
  isJsonObject,
  isJsonNumber,
} from '../../../base/util/json.js';

export interface SlackMessageEvent {
  type: 'message';
  subtype?: 'message_deleted' | 'message_changed' | 'channel_join' | string;
  channel: string;
  channel_type?: 'channel' | 'group' | 'im' | 'mpim';
  user?: string;
  text?: string;
  ts: string;
  thread_ts?: string;
  /** On a thread's parent in `conversations.history`. */
  reply_count?: number;
  /**
   * The `bot_message` subtype carries `bot_id` instead of `user`; transform.ts derives `owner:
   * bot:<bot_id>` from it.
   */
  bot_id?: string;
  /** Present on subtype='message_deleted'. */
  deleted_ts?: string;
  /** The author's workspace; which of the three Slack sends varies. */
  user_team?: string;
  source_team?: string;
  team?: string;
  edited?: { user?: string; ts: string };
  /** Present on subtype='message_changed': the message as it reads now. */
  message?: SlackMessageEvent;
  previous_message?: SlackMessageEvent;
}

export interface SlackEventEnvelope {
  type: 'event_callback';
  team_id: string;
  event_id: string;
  event_time: number;
  is_ext_shared_channel?: boolean;
  authorizations?: { team_id: string }[];
  event: SlackMessageEvent | { type: string; [k: string]: JsonValue };
}

export function isSlackEventEnvelope(x: JsonValue): x is JsonValue & SlackEventEnvelope {
  if (!isJsonObject(x)) return false;
  const o = x;
  if (o.type !== 'event_callback') return false;
  if (!isJsonString(o.team_id) || !isJsonString(o.event_id) || !isJsonNumber(o.event_time)) {
    return false;
  }
  const event = o.event;
  return isJsonObject(event) && isJsonString(event.type);
}

/** The workspace of the installed app, for the route, the key and the address. */
export function ownTeam(envelope: SlackEventEnvelope): string {
  // Slack's pages do not agree on whose id `team_id` holds for a message from another company.
  const own =
    envelope.is_ext_shared_channel === true ? envelope.authorizations?.[0]?.team_id : undefined;
  return isJsonString(own) ? own : envelope.team_id;
}

export function isSlackMessageEvent(
  x: JsonValue | SlackEventEnvelope['event'],
): x is SlackMessageEvent {
  if (x === null || typeof x !== 'object' || Array.isArray(x)) return false;
  const o = x;
  return o.type === 'message' && isJsonString(o.channel) && isJsonString(o.ts);
}
