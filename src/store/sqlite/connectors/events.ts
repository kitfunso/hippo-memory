// The event log by ConnectorEvent, whichever connector's table holds the key, and the archive a
// deletion event logs.

import { withWriteScope, type DatabaseSyncLike } from '../../../db/index.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { archiveRawMemories } from '../entries/raw-archive.js';
import { readEntriesByIds } from '../entries/entry-reads.js';
import { cleanArchivedMirrors } from '../entries/entry-writes.js';
import { deferDueMirrors } from '../folder-files/due-mirrors.js';
import { updateStatsUnlessBusy } from '../entries/index-and-stats.js';
import type { StoreFiles } from '../runtime/open.js';
import type {
  ArtifactDeletion,
  ArtifactLookup,
  ConnectorEvent,
  ConnectorEventRecord,
  DeliveryClaim,
  EventMarked,
} from '../../../base/ports/store/connectors.js';
import {
  githubEventMemory,
  githubEventRecord,
  githubEventSeen,
  markGitHubEventSeen,
} from './github.js';
import { markSlackEventSeen, slackEventMemory, slackEventRecord, slackEventSeen } from './slack.js';
import { holdOrRefuse } from './replay.js';
import type { RemovedRows } from '../../../base/ports/store/entry-writes.js';
import type { MemoryEntry } from '../../../base/memory/entry.js';
import type { MemoryId } from '../../../base/memory/memory-id.js';
import { storedMemoryId } from '../../rules/stored-memory-id.js';

// The tenant filter keeps one tenant's deletion from reaching another's row under the same ref.
const RAW_ROWS = `SELECT id FROM memories
  WHERE artifact_ref IN (SELECT value FROM json_each(?)) AND tenant_id = ? AND kind = 'raw'`;

// A key range, not LIKE: the ref index serves it and `_` in a ref stays a plain character.
const COMMENT_ROWS = `SELECT id FROM memories
  WHERE artifact_ref >= ? AND artifact_ref < ? AND tenant_id = ? AND kind = 'raw'`;

function rawRowIds(db: DatabaseSyncLike, lookup: ArtifactLookup): string[] {
  const { artifactRef, legacyArtifactRef, otherArtifactRefs = [], tenantId } = lookup;
  const refs = [artifactRef, legacyArtifactRef ?? artifactRef, ...otherArtifactRefs];
  const rows = cachedStatement(db, RAW_ROWS).all(JSON.stringify(refs), tenantId) as Array<{
    id: string;
  }>;
  if (lookup.includeComments === true) {
    for (const ref of new Set([artifactRef, legacyArtifactRef ?? artifactRef])) {
      // '0' is the character after '/', so the range holds each address under `<ref>/comment/`.
      const under = cachedStatement(db, COMMENT_ROWS).all(
        `${ref}/comment/`,
        `${ref}/comment0`,
        tenantId,
      ) as Array<{ id: string }>;
      rows.push(...under);
    }
  }
  return rows.map((row) => row.id);
}

function eventSeen(db: DatabaseSyncLike, event: ConnectorEvent): boolean {
  return event.connector === 'slack'
    ? slackEventSeen(db, event.eventId)
    : githubEventSeen(db, event.idempotencyKey);
}

/** False when the key was logged before: the insert ignores a taken key, so the first writer's
 * row stays. */
export function logEvent(
  db: DatabaseSyncLike,
  event: ConnectorEvent,
  memoryId: MemoryId | null,
): boolean {
  if (event.connector === 'slack') return markSlackEventSeen(db, event.eventId, memoryId);
  const { idempotencyKey, deliveryId, eventName } = event;
  return markGitHubEventSeen(db, { idempotencyKey, deliveryId, eventName, memoryId });
}

export function loggedMemory(db: DatabaseSyncLike, event: ConnectorEvent): string | null {
  return event.connector === 'slack'
    ? slackEventMemory(db, event.eventId)
    : githubEventMemory(db, event.idempotencyKey);
}

export function eventRecord(
  db: DatabaseSyncLike,
  event: ConnectorEvent,
  artifact?: ArtifactLookup,
): ConnectorEventRecord {
  const record =
    event.connector === 'slack'
      ? slackEventRecord(db, event.eventId)
      : githubEventRecord(db, event.idempotencyKey);
  if (record.seen || artifact === undefined) return record;
  const rowIds = rawRowIds(db, artifact);
  return { seen: false, memoryId: rowIds[0] ?? null, rowIds };
}

interface MarkedRows {
  readonly duplicate: boolean;
  readonly archivedIds: readonly MemoryId[];
  readonly removed?: RemovedRows;
}

function markOnce(
  db: DatabaseSyncLike,
  event: ConnectorEvent,
  deleted?: ArtifactDeletion,
): MarkedRows {
  if (deleted === undefined) return { duplicate: !logEvent(db, event, null), archivedIds: [] };
  if (eventSeen(db, event)) return { duplicate: true, archivedIds: [] };
  const ids = rawRowIds(db, deleted)
    .filter((id) => !deleted.keepIds?.includes(id))
    .map((id) => storedMemoryId({ table: 'memories', id, column: 'id' }, id));
  const firstId = ids[0];
  if (firstId === undefined) {
    logEvent(db, event, null);
    return { duplicate: false, archivedIds: [] };
  }
  const removed = withWriteScope(db, 'artifact_delete', () => {
    const { reason, actor: who, unasked, tenantId } = deleted;
    const whole = [...readEntriesByIds(db, ids, tenantId).values()];
    const alongside: MemoryEntry[] = [];
    archiveRawMemories(db, ids, { reason, who, unasked, alongside });
    logEvent(db, event, firstId);
    return { whole, alongside };
  });
  return { duplicate: false, archivedIds: ids, removed };
}

function markClaimed(
  db: DatabaseSyncLike,
  event: ConnectorEvent,
  deleted: ArtifactDeletion | undefined,
  claim: DeliveryClaim | undefined,
): MarkedRows {
  if (claim === undefined) return markOnce(db, event, deleted);
  return withWriteScope(db, 'claimed_event_seen', () => {
    holdOrRefuse(db, claim);
    return markOnce(db, event, deleted);
  });
}

/** Mirrors and the forgotten counter follow the commit, as for archiveRaw. */
export function markEventSeen(
  db: DatabaseSyncLike,
  files: StoreFiles,
  event: ConnectorEvent,
  deleted?: ArtifactDeletion,
  claim?: DeliveryClaim,
): EventMarked {
  const { duplicate, archivedIds, removed } = markClaimed(db, event, deleted, claim);
  for (const id of archivedIds) cleanArchivedMirrors(db, files, id);
  if (archivedIds.length > 0) {
    deferDueMirrors(files);
    const what = `removed ${archivedIds.join(', ')}`;
    updateStatsUnlessBusy(db, files, { forgotten: archivedIds.length }, what);
  }
  return { duplicate, archived: archivedIds.length, ...(removed && { removed }) };
}
