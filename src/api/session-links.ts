import type { EmittedBlock, Ledger } from '../base/ports/store/ledger.js';
import type {
  DeliveryEventInput,
  DeliveryRuntime,
  DeliveryWriteStore,
} from '../base/session/delivery.js';
import { errorClassFields, formatFields, log } from '../base/util/log.js';
import { rethrowIfRequestExpired } from '../base/errors/http-errors.js';
import { deliveryHome } from './ledger-db.js';
import type { Context } from './types.js';

export interface SessionEvidence {
  readonly links: readonly string[];
  readonly seen?: readonly string[];
}

export interface SessionTranscript {
  readonly sessionId: string;
  readonly transcriptPath: string;
}

export interface EvidenceSession {
  readonly sessionId: string;
  readonly runtime: DeliveryRuntime;
}

export interface EvidenceBooking {
  readonly linksBooked: number;
  readonly confirmed: number;
  readonly warnings: readonly string[];
  readonly line: string;
}

interface EvidenceRow {
  readonly ts: string;
  readonly tenantId: string;
  readonly sessionId: string;
  readonly runtime: DeliveryRuntime;
  readonly storeHash: string;
  readonly writeStore: DeliveryWriteStore;
}

type EvidenceLedger = Ledger & Required<Pick<Ledger, 'emittedBlocks' | 'recordEvidence'>>;

const booksEvidence = (ledger: Ledger): ledger is EvidenceLedger =>
  ledger.emittedBlocks !== undefined && ledger.recordEvidence !== undefined;

function evidenceEvent(
  row: EvidenceRow,
  link: Pick<DeliveryEventInput, 'eventType' | 'artifactRef' | 'confirmsEventId'>,
): DeliveryEventInput {
  return {
    ...row,
    ...link,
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

interface Booked {
  linksBooked: number;
  confirmed: number;
  readonly warnings: string[];
}

function warn(booked: Booked, line: string): void {
  log.warn(line);
  booked.warnings.push(line);
}

async function writeEvidence(
  ledger: EvidenceLedger,
  row: EvidenceRow,
  { links, seen }: SessionEvidence,
  booked: Booked,
): Promise<void> {
  const linkEvents = links.map((artifactRef) =>
    evidenceEvent(row, { eventType: 'session-link', artifactRef }),
  );
  if (linkEvents.length > 0) booked.linksBooked = await ledger.recordEvidence(linkEvents);
  const emitted = seen === undefined ? [] : await ledger.emittedBlocks(row.tenantId, row.sessionId);
  if (seen !== undefined && seen.length === 0 && emitted.length > 0) {
    const rows = `${emitted.length} ledger rows that sent a block`;
    warn(
      booked,
      `session evidence: session ${row.sessionId} has ${rows} but its transcript shows none`,
    );
  }
  const confirmEvents = matchSeen(emitted, seen ?? []).map((confirmsEventId) =>
    evidenceEvent(row, { eventType: 'delivery-confirm', confirmsEventId }),
  );
  if (confirmEvents.length > 0) booked.confirmed = await ledger.recordEvidence(confirmEvents);
}

const skipped = (line: string): EvidenceBooking => ({
  linksBooked: 0,
  confirmed: 0,
  warnings: [],
  line,
});

export async function bookSessionEvidence(
  ctx: Context,
  { sessionId, runtime }: EvidenceSession,
  evidence: SessionEvidence,
): Promise<EvidenceBooking> {
  const counts = `${evidence.links.length} links, ${evidence.seen?.length ?? 0} seen blocks`;
  const delivery = deliveryHome(ctx);
  if (delivery === null) {
    return skipped(`skip session evidence: no delivery ledger is on for this store (${counts})`);
  }
  const { ledger, folderFiles } = delivery.home;
  if (!booksEvidence(ledger)) {
    return skipped(`skip session evidence: this store's ledger books no evidence rows (${counts})`);
  }
  const booked: Booked = { linksBooked: 0, confirmed: 0, warnings: [] };
  try {
    const row: EvidenceRow = {
      ts: ctx.infra.clock().toISOString(),
      tenantId: ctx.tenantId,
      sessionId,
      runtime,
      storeHash: (await folderFiles.home()).hash,
      writeStore: delivery.writeStore,
    };
    await writeEvidence(ledger, row, evidence, booked);
  } catch (err) {
    rethrowIfRequestExpired(err);
    log.warn('session evidence: a ledger write failed', errorClassFields(err));
    booked.warnings.push(
      `session evidence: a ledger write failed:${formatFields(errorClassFields(err))}`,
    );
  }
  const { linksBooked, confirmed, warnings } = booked;
  const rows = `${linksBooked} link rows and ${confirmed} delivery confirmations`;
  return {
    linksBooked,
    confirmed,
    warnings,
    line: `booked ${rows} for session ${sessionId} (${counts})`,
  };
}
