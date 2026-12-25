import { QUARANTINE_SCOPE_PREFIX } from '../../../base/memory/liveness.js';
import type { MemoryEntry } from '../../../base/memory/entry.js';
import type { ConnectorEvent } from '../../../base/ports/store.js';
import { isJsonString } from '../../../base/util/json.js';
import { removingUnderSummaries } from '../../../domain/trust/reject-flow.js';
import { vetSecrets } from '../../../base/util/secret-detect.js';
import { blockHash } from '../../../base/util/token-text.js';
import { markSkipped, type ConnectorContext, type IngestResult } from '../ingest.js';
import type { DeliveryHold } from '../delivery-hold.js';
import { handleMessageDeleted, type DeletionResult } from './deletion.js';
import { editKey, ingestMessage } from './ingest.js';
import { messageRefs } from './ref.js';
import { scopeFromChannel, type ChannelMeta } from './scope.js';
import { hasBody, messageToRememberOpts, plainText } from './transform.js';
import type { SlackMessageEvent } from './types.js';

export interface EditInput {
  teamId: string;
  /** The envelope's `team_id`, where it is not `teamId`. */
  sentTeam?: string;
  channel: ChannelMeta;
  /** `event.message`: the message as it reads now. */
  message: SlackMessageEvent | undefined;
  /** `event.previous_message`: the message as it read before. */
  previous?: SlackMessageEvent;
  eventId: string;
  deliveryHold?: DeliveryHold;
}

type Edit = EditInput & { message: SlackMessageEvent };

/** Whether this edit's own key is logged, and else the row hippo holds of the message. */
async function readHeld(ctx: ConnectorContext, edit: Edit, revision: string) {
  const { teamId, channel, message } = edit;
  const own: ConnectorEvent = {
    connector: 'slack',
    eventId: editKey(teamId, channel.id, message.ts, revision),
  };
  const artifact = {
    ...messageRefs(teamId, edit.sentTeam ?? teamId, channel.id, message.ts),
    tenantId: ctx.tenantId,
  };
  const held = await ctx.store.connectorEvents.eventRecord(own, artifact);
  if (held.seen) return { logged: true, row: undefined };
  const [row] = held.memoryId ? await ctx.store.entriesByIds([held.memoryId], ctx.tenantId) : [];
  return { logged: false, row };
}

/** Compared as the write path stores it, so a masked secret does not read as a change. */
function readsTheSame(row: MemoryEntry, edit: Edit): boolean {
  const content = messageToRememberOpts(edit)?.content;
  if (content === undefined) return false;
  // An earlier version stored Slack's escapes; the same words must not send that row to review again.
  return [row.content, plainText(row.content)].includes(vetSecrets(content).content);
}

/** An event that names no `channel_type` leaves the privacy to the old row's scope, held or not. */
function withPrivacyOf(channel: ChannelMeta, row: MemoryEntry | undefined): ChannelMeta {
  if (channel.is_private !== undefined) return channel;
  const home = row?.scope?.replace(QUARANTINE_SCOPE_PREFIX, '');
  return {
    ...channel,
    is_private: home !== scopeFromChannel({ id: channel.id, is_private: false }),
  };
}

/** Archives the old rows; false when hippo held none. No delivery hold: that goes on the second write only. */
async function archiveOld(ctx: ConnectorContext, edit: Edit): Promise<boolean> {
  const { teamId, channel, message, eventId } = edit;
  const events = ctx.store.connectorEvents;
  const event: ConnectorEvent = { connector: 'slack', eventId };
  const by = { tenantId: ctx.tenantId, actor: ctx.actor.subject };
  const done = await removingUnderSummaries(ctx.store, { ...by, ownScope: null }, () =>
    events.markEventSeen(event, {
      ...messageRefs(teamId, edit.sentTeam ?? teamId, channel.id, message.ts),
      ...by,
      reason: `source_edited:slack:${teamId}:${channel.id}:${message.ts}`,
      unasked: true,
    }),
  );
  if (done.archived > 0) return true;
  // A duplicate with a memory: the process stopped between the two writes and Slack sent the event again.
  return done.duplicate && (await events.eventRecord(event)).memoryId !== null;
}

/** Whether hippo could not have stored the message as it read before: too short, so it is new to hippo. */
function wasTooShort(previous: SlackMessageEvent | undefined): boolean {
  return isJsonString(previous?.text) && !hasBody(previous.text);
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
      sentTeam: input.sentTeam,
      channelId: channel.id,
      deletedTs: message.ts,
      eventId,
      deliveryHold,
    });
  }
  // A bot may change its text and send no `edited`, so the text decides; the event's id then names the edit.
  // `edited.ts` is a whole second, so the text's hash tells two edits of one second apart.
  const editedAt = isJsonString(message.edited?.ts) ? message.edited.ts : eventId;
  const revision = `${editedAt}:${blockHash(isJsonString(message.text) ? message.text : '')}`;
  const edit = { ...input, message };
  const held = await readHeld(ctx, edit, revision);
  // Sent before under another `event_id`: going on would archive the row that edit wrote.
  // Same text, a link preview say: a row an admin approved must not go back to review.
  if (held.logged || (held.row && readsTheSame(held.row, edit))) return skip();
  // Never write a message hippo did not hold: a person may have removed it here on purpose.
  if (!(await archiveOld(ctx, edit)) && !wasTooShort(input.previous)) {
    await deliveryHold?.first(async () => undefined);
    return { status: 'skipped', memoryId: null };
  }
  const to = withPrivacyOf(channel, held.row);
  return ingestMessage(ctx, { teamId, channel: to, message, revision, deliveryHold });
}
