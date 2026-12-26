// What one Slack message event does, for the webhook and for the dead-letter replay.
import type { ConnectorContext, IngestStatus } from '../ingest.js';
import type { DeliveryHold } from '../delivery-hold.js';
import { handleMessageDeleted, type DeletionStatus } from './deletion.js';
import { handleMessageChanged } from './edit.js';
import { ingestMessage } from './ingest.js';
import { ownTeam, type SlackEventEnvelope, type SlackMessageEvent } from './types.js';

export interface Routed {
  status: IngestStatus | DeletionStatus;
  memoryId?: string | null;
}

export async function routeMessage(
  ctx: ConnectorContext,
  envelope: SlackEventEnvelope,
  inner: SlackMessageEvent,
  deliveryHold?: DeliveryHold,
): Promise<Routed> {
  const teamId = ownTeam(envelope);
  const eventId = envelope.event_id;
  if (inner.subtype === 'message_deleted' && inner.deleted_ts) {
    const target = {
      teamId,
      sentTeam: envelope.team_id,
      channelId: inner.channel,
      deletedTs: inner.deleted_ts,
    };
    return handleMessageDeleted(ctx, { ...target, eventId, deliveryHold });
  }
  const channel = {
    id: inner.channel,
    // Unset only on an edit that names no type: the old row decides there.
    is_private:
      inner.subtype === 'message_changed' && inner.channel_type === undefined
        ? undefined
        : inner.channel_type !== 'channel',
    is_im: inner.channel_type === 'im',
    is_mpim: inner.channel_type === 'mpim',
    is_ext_shared: envelope.is_ext_shared_channel === true,
  };
  if (inner.subtype === 'message_changed') {
    return handleMessageChanged(ctx, {
      teamId,
      sentTeam: envelope.team_id,
      channel,
      message: inner.message,
      previous: inner.previous_message,
      eventId,
      deliveryHold,
    });
  }
  return ingestMessage(ctx, { teamId, channel, message: inner, sentAs: eventId, deliveryHold });
}
