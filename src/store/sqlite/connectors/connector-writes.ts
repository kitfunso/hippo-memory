// hippo.db's half of the ConnectorWrites store group: a write, archive or held supersede with its
// companion rows, in one transaction on one handle.
import type { DatabaseSyncLike } from '../../../db/index.js';
import { DeliveryHeldError } from '../../../base/errors/delivery-held.js';
import { logEvent, loggedMemory } from './events.js';
import { claimDelivery, holdOrRefuse } from './replay.js';
import type { Handles, StoreFiles } from '../runtime/open.js';
import { bound } from '../runtime/bound.js';
import { openStore } from '../runtime/handles.js';
import type {
  ConnectorArchive,
  ConnectorWrite,
  ConnectorWriteOutcome,
  ConnectorWrites,
  DeliveryClaim,
  HeldSupersede,
} from '../../../base/ports/store.js';
import { recordQuarantine } from './quarantine.js';
import { deferDueMirrors } from '../folder-files/due-mirrors.js';
import { stampOriginProject } from '../entries/entry-row.js';
import {
  writeEntryMirrors,
  archiveRaw,
  commitSupersede,
  writeInOwnTenant,
} from '../entries/entry-writes.js';
import { parseMemoryId } from '../../../base/memory/memory-id.js';

/** Unwinds a write whose event key is already logged. Caught in this file, so no caller ever
 * sees it. */
class EventAlreadyLogged extends Error {}

function writeWithCompanions(
  db: DatabaseSyncLike,
  { entry, actor, event, quarantine }: ConnectorWrite,
  claim: DeliveryClaim | undefined,
): void {
  writeInOwnTenant(db, entry, actor, (handle, writtenId) => {
    const memoryId = parseMemoryId(writtenId);
    if (claim) holdOrRefuse(handle, claim);
    if (event && !logEvent(handle, event, memoryId)) throw new EventAlreadyLogged();
    if (quarantine) {
      recordQuarantine(handle, {
        tenantId: entry.tenantId,
        memoryId,
        originalScope: quarantine.originalScope,
        reason: quarantine.reason,
        actor,
      });
    }
  });
}

function holdAlone(db: DatabaseSyncLike, claim: DeliveryClaim | undefined): void {
  if (claim && !claimDelivery(db, claim)) throw new DeliveryHeldError(claim.connector);
}

function writeOnce(
  db: DatabaseSyncLike,
  write: ConnectorWrite,
  claim: DeliveryClaim | undefined,
): ConnectorWriteOutcome {
  try {
    writeWithCompanions(db, write, claim);
    return { outcome: 'written' };
  } catch (err) {
    if (!(err instanceof EventAlreadyLogged) || !write.event) throw err;
    holdAlone(db, claim);
    return { outcome: 'duplicate', memoryId: loggedMemory(db, write.event) };
  }
}

export function archiveConnectorEntry(
  db: DatabaseSyncLike,
  files: StoreFiles,
  archive: ConnectorArchive,
  claim?: DeliveryClaim,
): string {
  return archiveRaw(db, files, archive, {
    afterArchive: (handle, archivedId) => {
      if (claim) holdOrRefuse(handle, claim);
      logEvent(handle, archive.event, parseMemoryId(archivedId));
    },
  });
}

/** supersede with the successor's record and quarantine row in its scope; the mirror follows the commit. */
function supersedeHeld(db: DatabaseSyncLike, files: StoreFiles, write: HeldSupersede): void {
  const successor = stampOriginProject(files, write.successor);
  const { tenantId, actor, quarantine } = write;
  commitSupersede(db, { ...write, successor }, (handle, writtenId) => {
    recordQuarantine(handle, {
      tenantId,
      memoryId: parseMemoryId(writtenId),
      actor,
      ...quarantine,
    });
  });
  writeEntryMirrors(db, files.hippoRoot, successor);
  deferDueMirrors(files);
}

export function writeConnectorEntry(
  db: DatabaseSyncLike,
  files: StoreFiles,
  write: ConnectorWrite,
  claim?: DeliveryClaim,
): ConnectorWriteOutcome {
  const entry = stampOriginProject(files, write.entry);
  const result = writeOnce(db, { ...write, entry }, claim);
  if (result.outcome === 'written') writeEntryMirrors(db, files.hippoRoot, entry);
  return result;
}

export function sqliteConnectorWrites({ on, files }: Handles): ConnectorWrites {
  return {
    ...bound<Pick<ConnectorWrites, 'writeConnectorEntry'>>(
      on,
      {
        writeConnectorEntry: (db, write) => writeConnectorEntry(db, files, write),
      },
      openStore,
    ),
    ...bound<Pick<ConnectorWrites, 'archiveConnectorEntry' | 'supersedeHeld'>>(on, {
      archiveConnectorEntry: (db, archive) => archiveConnectorEntry(db, files, archive),
      supersedeHeld: (db, write) => supersedeHeld(db, files, write),
    }),
  };
}
