import type { ConnectorEvent } from '../../../base/ports/store.js';
import type { ConnectorContext } from '../ingest.js';
import { withHold, type DeliveryHold } from '../delivery-hold.js';
import { removingUnderSummaries } from '../../../domain/trust/reject-flow.js';
import { messageRefs } from './ref.js';

export interface DeletionInput {
  teamId: string;
  /** The envelope's `team_id`, where it is not `teamId`. */
  sentTeam?: string;
  channelId: string;
  deletedTs: string;
  eventId: string;
  deliveryHold?: DeliveryHold;
}

export type DeletionStatus = 'archived' | 'not_found' | 'duplicate';

export interface DeletionResult {
  status: DeletionStatus;
}

/** Archives every raw row of the message. */
export async function handleMessageDeleted(
  ctx: ConnectorContext,
  input: DeletionInput,
): Promise<DeletionResult> {
  const { teamId, channelId, deletedTs } = input;
  const event: ConnectorEvent = { connector: 'slack', eventId: input.eventId };
  const deletion = {
    ...messageRefs(teamId, input.sentTeam ?? teamId, channelId, deletedTs),
    tenantId: ctx.tenantId,
    actor: ctx.actor.subject,
    reason: `source_deleted:slack:${teamId}:${channelId}:${deletedTs}`,
  };
  const by = { tenantId: ctx.tenantId, actor: ctx.actor.subject, ownScope: null };
  // The facts read out of the rows go with them, and a summary quotes its facts.
  const done = await removingUnderSummaries(ctx.store, by, () =>
    withHold(
      input.deliveryHold,
      (writes, claim) => writes.markEventSeen(event, deletion, claim),
      () => ctx.store.connectorEvents.markEventSeen(event, deletion),
    ),
  );
  if (done.duplicate) return { status: 'duplicate' };
  return { status: done.archived === 0 ? 'not_found' : 'archived' };
}
