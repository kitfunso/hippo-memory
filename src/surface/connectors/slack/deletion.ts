import { rawArchiveForEvent } from '../../../api/index.js';
import type { ConnectorEvent } from '../../../base/ports/store.js';
import type { ConnectorContext } from '../ingest.js';
import { withHold, type DeliveryHold } from '../delivery-hold.js';
import { parseMemoryId, type MemoryId } from '../../../base/memory/memory-id.js';

export interface DeletionInput {
  teamId: string;
  channelId: string;
  deletedTs: string;
  eventId: string;
  deliveryHold?: DeliveryHold;
}

export type DeletionStatus = 'archived' | 'not_found' | 'duplicate';

export interface DeletionResult {
  status: DeletionStatus;
  memoryId: MemoryId | null;
}

export async function handleMessageDeleted(
  ctx: ConnectorContext,
  input: DeletionInput,
): Promise<DeletionResult> {
  const events = ctx.store.connectorEvents;
  const event: ConnectorEvent = { connector: 'slack', eventId: input.eventId };
  const target = await events.eventRecord(event, {
    artifactRef: `slack://${input.teamId}/${input.channelId}/${input.deletedTs}`,
    tenantId: ctx.tenantId,
  });
  if (target.seen) return { status: 'duplicate', memoryId: null };
  if (!target.memoryId) {
    await withHold(
      input.deliveryHold,
      (writes, claim) => writes.markEventSeen(event, undefined, claim),
      () => events.markEventSeen(event),
    );
    return { status: 'not_found', memoryId: null };
  }
  const memoryId = parseMemoryId(target.memoryId);
  const reason = `source_deleted:slack:${input.teamId}:${input.channelId}:${input.deletedTs}`;
  await withHold(
    input.deliveryHold,
    (writes, claim) =>
      rawArchiveForEvent(ctx, memoryId, reason, event, (archive) =>
        writes.archiveConnectorEntry(archive, claim),
      ),
    () => rawArchiveForEvent(ctx, memoryId, reason, event),
  );
  return { status: 'archived', memoryId };
}
