import { rawArchiveForEvent } from '../../../api/index.js';
import type { ConnectorEvent } from '../../../base/ports/store.js';
import type { ConnectorContext } from '../ingest.js';
import { withHold, type DeliveryHold } from '../delivery-hold.js';

export interface DeletionInput {
  teamId: string;
  channelId: string;
  deletedTs: string;
  eventId: string;
  hold?: DeliveryHold;
}

export type DeletionStatus = 'archived' | 'not_found' | 'duplicate';

export interface DeletionResult {
  status: DeletionStatus;
  memoryId: string | null;
}

/** Handles Slack `message_deleted`. The store logs the event in the archive's own transaction,
 * so a crash cannot leave a retry answering `not_found` where `duplicate` is due. */
export async function handleMessageDeleted(
  ctx: ConnectorContext,
  input: DeletionInput,
): Promise<DeletionResult> {
  const events = ctx.store.connectorEvents;
  const event: ConnectorEvent = { connector: 'slack', eventId: input.eventId };
  // The tenant in the lookup is load-bearing: without it a deletion event from tenant A could
  // archive tenant B's raw row sharing the same artifact_ref.
  const target = await events.eventRecord(event, {
    artifactRef: `slack://${input.teamId}/${input.channelId}/${input.deletedTs}`,
    tenantId: ctx.tenantId,
  });
  if (target.seen) return { status: 'duplicate', memoryId: null };
  const memoryId = target.memoryId;
  if (!memoryId) {
    // No row to archive: the event is still marked seen, so a retry answers 'duplicate'.
    await withHold(input.hold, (claim) => events.markEventSeen(event, undefined, claim));
    return { status: 'not_found', memoryId: null };
  }
  const reason = `source_deleted:slack:${input.teamId}:${input.channelId}:${input.deletedTs}`;
  await withHold(input.hold, (claim) => rawArchiveForEvent(ctx, memoryId, reason, event, claim));
  return { status: 'archived', memoryId };
}
