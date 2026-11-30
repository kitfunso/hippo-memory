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
  eventId: string;
  deliveryHold?: DeliveryHold;
}

export async function ingestMessage(
  ctx: ConnectorContext,
  input: IngestInput,
): Promise<IngestResult> {
  const events = ctx.store.connectorEvents;
  const event: ConnectorEvent = { connector: 'slack', eventId: input.eventId };
  const seen = await events.eventRecord(event);
  if (seen.seen) {
    return { status: seen.memoryId === null ? 'skipped' : 'duplicate', memoryId: seen.memoryId };
  }

  return rememberWithEventLog(ctx, event, messageToRememberOpts(input), input.deliveryHold);
}
