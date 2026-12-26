// The removal every connector shares: a message or comment that was deleted or edited at its source.
import { removeSharedCopies } from '../../api/memories/removal.js';
import type { ConnectorEvent } from '../../base/ports/store.js';
import type { ArtifactDeletion, EventMarked } from '../../base/ports/store/connectors.js';
import { removingUnderSummaries } from '../../domain/trust/reject-flow.js';
import { withHold, type DeliveryHold } from './delivery-hold.js';
import type { ConnectorContext } from './ingest.js';

/** Logs the event and archives its raw rows, then removes the copies hippo shared of what went. A
 * copy that could not go is logged and changes no answer: the event is on record by then. */
export async function removeAtSource(
  ctx: ConnectorContext,
  event: ConnectorEvent,
  artifact: Omit<ArtifactDeletion, 'tenantId' | 'actor'>,
  hold?: DeliveryHold,
): Promise<EventMarked> {
  const by = { tenantId: ctx.tenantId, actor: ctx.actor.subject };
  const deletion = { ...artifact, ...by };
  // The facts read out of the rows go with them, and a summary quotes its facts.
  return removingUnderSummaries(ctx.store, { ...by, ownScope: null }, async () => {
    const done = await withHold(
      hold,
      (writes, claim) => writes.markEventSeen(event, deletion, claim),
      () => ctx.store.connectorEvents.markEventSeen(event, deletion),
    );
    const { whole = [], alongside = [] } = done.removed ?? {};
    const { unasked } = artifact;
    // Before the summaries: the event is on record, so no retry comes back for a copy.
    await removeSharedCopies(ctx, [...whole, ...alongside], { promoted: 'keep', unasked });
    return done;
  });
}
