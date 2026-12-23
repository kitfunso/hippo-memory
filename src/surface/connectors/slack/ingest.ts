import type { ConnectorEvent } from '../../../base/ports/store.js';
import { rememberWithEventLog, type ConnectorContext, type IngestResult } from '../ingest.js';
import { messageToRememberOpts } from './transform.js';
import type { DeliveryHold } from '../delivery-hold.js';
import type { ChannelMeta } from './scope.js';
import type { SlackMessageEvent } from './types.js';

export interface IngestInput {
  teamId: string;
  channel: ChannelMeta;
  message: SlackMessageEvent;
  /** Slack's own `event_id`, on the live path only. */
  sentAs?: string;
  /** `edited.ts` of the new text; never together with `sentAs`, which the edit has already logged. */
  editedTs?: string;
  deliveryHold?: DeliveryHold;
}

// The prefix stays: stores already hold these keys from earlier imports.
export const messageKey = (team: string, channel: string, ts: string): string =>
  `backfill:${team}:${channel}:${ts}`;

export const editKey = (team: string, channel: string, ts: string, editedTs: string): string =>
  `${messageKey(team, channel, ts)}:${editedTs}`;

export async function ingestMessage(
  ctx: ConnectorContext,
  input: IngestInput,
): Promise<IngestResult> {
  const events = ctx.store.connectorEvents;
  const { teamId, channel, message, sentAs, editedTs } = input;
  const eventId =
    editedTs === undefined
      ? messageKey(teamId, channel.id, message.ts)
      : editKey(teamId, channel.id, message.ts, editedTs);
  const event: ConnectorEvent = { connector: 'slack', eventId };
  let seen = await events.eventRecord(event);
  // A message logged by an earlier version under `event_id`, which Slack now sends again.
  if (!seen.seen && sentAs !== undefined) {
    seen = await events.eventRecord({ connector: 'slack', eventId: sentAs });
  }
  if (seen.seen) {
    return { status: seen.memoryId === null ? 'skipped' : 'duplicate', memoryId: seen.memoryId };
  }

  return rememberWithEventLog(ctx, event, messageToRememberOpts(input), input.deliveryHold);
}
