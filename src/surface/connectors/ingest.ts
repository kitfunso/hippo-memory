// The write half every connector's ingest shares, after its own pre-check of the event log.

import { rememberUntrusted, type ConnectorRememberOptions } from '../../api/index.js';
import type { ContextReach, ContextWith } from '../../api/types.js';
import type { ConnectorEvent, OptionalGroup, StoreWith } from '../../base/ports/store.js';
import { reviewKindOf } from '../../base/records/review-kind.js';
import { RejectedValueError } from '../../base/errors/api-errors.js';
import { MIN_CONTENT_CHARS } from '../../base/memory/entry.js';
import type { HippoConfig } from '../../base/config/config.js';
import type { InfraPorts } from '../../base/ports/infra.js';
import { withHold, type DeliveryHold } from './delivery-hold.js';

/** The groups every connector reaches: its event log, and the writes that commit with an event. */
export const CONNECTOR_GROUPS = [
  'connectorWrites',
  'connectorEvents',
] as const satisfies readonly OptionalGroup[];
export type ConnectorGroup = (typeof CONNECTOR_GROUPS)[number];
export type ConnectorStore = StoreWith<ConnectorGroup, 'heldWrites'>;
export type ConnectorContext = ContextWith<ConnectorGroup>;

/** What the server hands a connector's webhook: the store, its config and the outside services. */
export interface WebhookPorts {
  store: ConnectorStore;
  config: HippoConfig;
  infra: InfraPorts;
  /** The global store a removal reaches; a team's own store has none. */
  reach?: ContextReach;
}

export type IngestStatus = 'ingested' | 'duplicate' | 'skipped' | 'skipped_duplicate';

export interface IngestResult {
  status: IngestStatus;
  memoryId: string | null;
  /** Why the new memory waits for review; absent when it does not. */
  held?: string;
}

export type WaitingKind = 'outside-author' | 'instruction' | 'lesson';

/** What an import did so far; the command makes it, so a stopped import can report too. */
export interface ImportCounts {
  added: number;
  known: number;
  waiting: Record<WaitingKind, number>;
}

export function newImportCounts(): ImportCounts {
  return { added: 0, known: 0, waiting: { 'outside-author': 0, instruction: 0, lesson: 0 } };
}

function waitingKind(reason: string): WaitingKind {
  if (reason.startsWith('outside-author:')) return 'outside-author';
  return reviewKindOf(reason) === 'lesson' ? 'lesson' : 'instruction';
}

/** A skipped item holds no memory, so it counts in none. */
export function countImport(counts: ImportCounts | undefined, result: IngestResult): void {
  if (!counts || result.status === 'skipped') return;
  if (result.status !== 'ingested') counts.known++;
  else if (result.held === undefined) counts.added++;
  else counts.waiting[waitingKind(result.held)]++;
}

export async function rememberWithEventLog(
  ctx: ConnectorContext,
  event: ConnectorEvent,
  opts: ConnectorRememberOptions | null,
  deliveryHold?: DeliveryHold,
): Promise<IngestResult> {
  // The store refuses a shorter text, and one refusal would stop a whole import.
  if (!opts || opts.content.trim().length < MIN_CONTENT_CHARS) {
    return markSkipped(ctx, event, deliveryHold);
  }
  try {
    const result = await withHold(
      deliveryHold,
      (writes, claim) =>
        rememberUntrusted(ctx, {
          ...opts,
          event,
          write: (write) => writes.writeConnectorEntry(write, claim),
        }),
      () => rememberUntrusted(ctx, { ...opts, event }),
    );
    if (result.duplicate) {
      return { status: 'skipped_duplicate', memoryId: result.duplicate.memoryId };
    }
    return { status: 'ingested', memoryId: result.id, held: result.quarantined?.reason };
  } catch (e) {
    if (e instanceof RejectedValueError) return markSkipped(ctx, event, deliveryHold);
    throw e;
  }
}

export async function markSkipped(
  ctx: ConnectorContext,
  event: ConnectorEvent,
  deliveryHold: DeliveryHold | undefined,
): Promise<IngestResult> {
  await withHold(
    deliveryHold,
    (writes, claim) => writes.markEventSeen(event, undefined, claim),
    () => ctx.store.connectorEvents.markEventSeen(event),
  );
  return { status: 'skipped', memoryId: null };
}
