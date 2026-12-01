import type { EmittedBlock } from '../base/ports/store/ledger.js';
import type { DeliveryEventInput, DeliveryWriteStore } from '../base/session/delivery.js';
import { errorClassFields, log } from '../base/util/log.js';
import { deliveryHome } from './ledger-db.js';
import type { Context } from './types.js';

export interface SessionEvidence {
  readonly links: readonly string[];
  readonly seen?: readonly string[];
}

export interface EvidenceBooking {
  readonly linksBooked: number;
  readonly confirmed: number;
  readonly line: string;
}

interface EvidenceRow {
  readonly ts: string;
  readonly tenantId: string;
  readonly sessionId: string;
  readonly storeHash: string;
  readonly writeStore: DeliveryWriteStore;
}

function evidenceEvent(
  row: EvidenceRow,
  link: Pick<DeliveryEventInput, 'eventType' | 'artifactRef' | 'confirmsEventId'>,
): DeliveryEventInput {
  return {
    ...row,
    ...link,
    runtime: 'claude-code',
    surface: 'hook',
    projectHash: null,
    sessionState: 'payload',
    hostTurnId: null,
    promptHash: null,
    promptLength: 0,
    queryHash: null,
    recallTraceId: null,
    blockState: 'empty',
    promptRecall: false,
    consideredCount: 0,
    filteredCount: 0,
    selectedCount: 0,
    emittedCount: 0,
    rejectedCount: 0,
    rejectedUnlisted: 0,
    sectionsShown: 0,
    sectionsDropped: 0,
    budgetTokens: 0,
    selectedTokens: 0,
    injectedTokens: 0,
    staticHash: null,
    recallHash: null,
    emittedHash: null,
    elapsedMs: 0,
    candidates: [],
  };
}

function matchSeen(emitted: readonly EmittedBlock[], seen: readonly string[]): number[] {
  const byHash = new Map<string, number[]>();
  for (const { eventId, emittedHash } of emitted) {
    const ids = byHash.get(emittedHash);
    if (ids === undefined) byHash.set(emittedHash, [eventId]);
    else ids.push(eventId);
  }
  const confirms: number[] = [];
  for (const hash of seen) {
    const eventId = byHash.get(hash)?.shift();
    if (eventId !== undefined) confirms.push(eventId);
  }
  return confirms;
}

export async function bookSessionEvidence(
  ctx: Context,
  sessionId: string,
  { links, seen }: SessionEvidence,
): Promise<EvidenceBooking> {
  const counts = `${links.length} links, ${seen?.length ?? 0} seen blocks`;
  const delivery = deliveryHome(ctx);
  if (delivery === null) {
    return {
      linksBooked: 0,
      confirmed: 0,
      line: `skip session evidence: no delivery ledger is on for this store (${counts})`,
    };
  }
  const { ledger, folderFiles } = delivery.home;
  let linksBooked = 0;
  let confirmed = 0;
  try {
    const row: EvidenceRow = {
      ts: ctx.infra.clock().toISOString(),
      tenantId: ctx.tenantId,
      sessionId,
      storeHash: (await folderFiles.home()).hash,
      writeStore: delivery.writeStore,
    };
    const linkEvents = links.map((artifactRef) =>
      evidenceEvent(row, { eventType: 'session-link', artifactRef }),
    );
    if (linkEvents.length > 0) linksBooked = await ledger.recordEvidence(linkEvents);
    const emitted = seen === undefined ? [] : await ledger.emittedBlocks(ctx.tenantId, sessionId);
    if (seen !== undefined && seen.length === 0 && emitted.length > 0) {
      const rows = `${emitted.length} ledger rows that sent a block`;
      log.warn(`session evidence: session ${sessionId} has ${rows} but its transcript shows none`);
    }
    const confirmEvents = matchSeen(emitted, seen ?? []).map((confirmsEventId) =>
      evidenceEvent(row, { eventType: 'delivery-confirm', confirmsEventId }),
    );
    if (confirmEvents.length > 0) confirmed = await ledger.recordEvidence(confirmEvents);
  } catch (err) {
    log.warn('session evidence: a ledger write failed', errorClassFields(err));
  }
  const booked = `${linksBooked} link rows and ${confirmed} delivery confirmations`;
  return { linksBooked, confirmed, line: `booked ${booked} for session ${sessionId} (${counts})` };
}
