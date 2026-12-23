import type { ConnectorEvent } from '../../../base/ports/store.js';
import { isJsonString } from '../../../base/util/json.js';
import { markSkipped, type ConnectorContext, type IngestResult } from '../ingest.js';
import type { DeliveryHold } from '../delivery-hold.js';
import { handleMessageDeleted, type DeletionResult } from './deletion.js';
import { editKey, ingestMessage } from './ingest.js';
import { messageRefs } from './ref.js';
import type { ChannelMeta } from './scope.js';
import { messageToRememberOpts } from './transform.js';
import type { SlackMessageEvent } from './types.js';

export interface EditInput {
  teamId: string;
  channel: ChannelMeta;
  /** `event.message`: the message as it reads now. */
  message: SlackMessageEvent | undefined;
  eventId: string;
  deliveryHold?: DeliveryHold;
}

type Edit = EditInput & { message: SlackMessageEvent };

/** Whether hippo has this edit already: its own key is logged, or the row reads the same. */
async function hasEdit(ctx: ConnectorContext, edit: Edit, editedTs: string): Promise<boolean> {
  const { teamId, channel, message } = edit;
  const own: ConnectorEvent = {
    connector: 'slack',
    eventId: editKey(teamId, channel.id, message.ts, editedTs),
  };
  const artifact = { ...messageRefs(teamId, channel.id, message.ts), tenantId: ctx.tenantId };
  const held = await ctx.store.connectorEvents.eventRecord(own, artifact);
  // Sent before under another `event_id`: going on would archive the row that edit wrote.
  if (held.seen) return true;
  if (!held.memoryId) return false;
  const [row] = await ctx.store.entriesByIds([held.memoryId], ctx.tenantId);
  // Same text: a row an admin approved must not go back to review.
  return (
    row !== undefined &&
    row.content === messageToRememberOpts({ teamId, channel, message })?.content
  );
}

/** Archives the old rows; false when hippo held none. No delivery hold: that goes on the second write only. */
async function archiveOld(ctx: ConnectorContext, edit: Edit): Promise<boolean> {
  const { teamId, channel, message, eventId } = edit;
  const events = ctx.store.connectorEvents;
  const event: ConnectorEvent = { connector: 'slack', eventId };
  const done = await events.markEventSeen(event, {
    ...messageRefs(teamId, channel.id, message.ts),
    tenantId: ctx.tenantId,
    actor: ctx.actor.subject,
    reason: `source_edited:slack:${teamId}:${channel.id}:${message.ts}`,
  });
  if (done.archived > 0) return true;
  // A duplicate with a memory: the process stopped between the two writes and Slack sent the event again.
  return done.duplicate && (await events.eventRecord(event)).memoryId !== null;
}

export async function handleMessageChanged(
  ctx: ConnectorContext,
  input: EditInput,
): Promise<IngestResult | DeletionResult> {
  const { teamId, channel, message, eventId, deliveryHold } = input;
  const skip = () => markSkipped(ctx, { connector: 'slack', eventId }, deliveryHold);
  if (!message || !isJsonString(message.ts)) return skip();
  // The text was deleted and only its replies stay.
  if (message.subtype === 'tombstone') {
    return handleMessageDeleted(ctx, {
      teamId,
      channelId: channel.id,
      deletedTs: message.ts,
      eventId,
      deliveryHold,
    });
  }
  const editedTs = message.edited?.ts;
  // No `edited`: Slack only added a link preview.
  if (!isJsonString(editedTs)) return skip();
  const edit = { ...input, message };
  if (await hasEdit(ctx, edit, editedTs)) return skip();
  // Never write a message hippo did not hold: a person may have removed it here on purpose.
  if (!(await archiveOld(ctx, edit))) {
    await deliveryHold?.first(async () => undefined);
    return { status: 'skipped', memoryId: null };
  }
  return ingestMessage(ctx, { teamId, channel, message, editedTs, deliveryHold });
}
