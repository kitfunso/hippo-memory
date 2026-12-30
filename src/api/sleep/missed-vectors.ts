// The notes a stopped or offline write left without a search vector, embedded at the end of a sleep.
import { generateId, type MemoryEntry } from '../../base/memory/entry.js';
import { isQuarantineScope } from '../../base/memory/liveness.js';
import { CLOSED_SCOPE, isConnectorRow } from '../../base/scope/recall-scope.js';
import { isSessionDigestRow } from '../../base/session/session-digest-row.js';
import { wallMs } from '../../base/util/deadline.js';
import { embedMissing } from '../../domain/search/embed-memories.js';
import { embedTargetOf } from '../detached.js';
import type { SleepContext } from '../types.js';
import type { SleepResult } from './sleep.js';

const REPAIR_MS = 60_000;

// A held or rejected text and a connector's row get no vector when written, and a closed scope stays closed.
// A session digest is rewritten under one id and a vector would stay that of its old text.
const wanted = (row: MemoryEntry): boolean =>
  !isQuarantineScope(row.scope) &&
  row.scope !== CLOSED_SCOPE &&
  !isConnectorRow(row) &&
  !isSessionDigestRow(row);

/** Starts at a random id, so that rows that always fail cannot hold up the rest. */
export async function embedMissedRows(ctx: SleepContext, result: SleepResult): Promise<void> {
  const run = { wanted, startId: generateId(), until: wallMs() + REPAIR_MS };
  const embedded = await embedMissing(embedTargetOf(ctx), run);
  if (embedded.notes > 0) result.embedded = embedded;
}
