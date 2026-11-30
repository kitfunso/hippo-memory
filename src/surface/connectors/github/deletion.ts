import type { ConnectorContext } from '../ingest.js';
import { withHold, type DeliveryHold } from '../delivery-hold.js';
import { legacyGitHubRef } from './ref.js';

export interface DeletionInput {
  artifactRef: string;
  idempotencyKey: string;
  deliveryId: string;
  eventName: string;
  ownsBareRefs?: boolean;
  hold?: DeliveryHold;
}

export type DeletionStatus = 'archived' | 'archive_skipped_not_found' | 'duplicate';

export interface DeletionResult {
  status: DeletionStatus;
  archivedCount: number;
}

export async function handleCommentDeleted(
  ctx: ConnectorContext,
  input: DeletionInput,
): Promise<DeletionResult> {
  const { artifactRef, idempotencyKey, deliveryId, eventName, ownsBareRefs } = input;
  const event = { connector: 'github', idempotencyKey, deliveryId, eventName } as const;
  const deletion = {
    tenantId: ctx.tenantId,
    actor: ctx.actor.subject,
    artifactRef,
    legacyArtifactRef: ownsBareRefs === true ? legacyGitHubRef(artifactRef) : undefined,
    reason: `source_deleted:github:${eventName}:${deliveryId}`,
  };
  const done = await withHold(input.hold, (claim) =>
    ctx.store.connectorEvents.markEventSeen(event, deletion, claim),
  );
  if (done.duplicate) return { status: 'duplicate', archivedCount: 0 };
  if (done.archived === 0) return { status: 'archive_skipped_not_found', archivedCount: 0 };
  return { status: 'archived', archivedCount: done.archived };
}
