/** Which captured lines may keep the sentences beside them. */
import type { MemoryEntry } from '../../../base/memory/entry.js';
import { besideParts, withoutNeighbours } from '../../../base/util/beside-line.js';
import type { NeighbourCheckOptions } from '../../../base/ports/store/capture.js';
import type { ForgottenCheck } from '../../../base/ports/store/rejections.js';
import { captureQuestion, placeOf } from '../../../base/records/forgotten-value.js';
import { rejectionDigest } from '../../../base/records/rejection-digest.js';
import { statedText } from '../../../base/session/lead-label.js';
import type { DatabaseSyncLike } from '../../../db/index.js';
import { forgottenAmong, saidAfter } from '../review/forgotten.js';
import { holdReplaced } from '../review/neighbour-cleanup.js';
import { rejectedValues } from '../review/rejection.js';

/** Each check whose row keeps a sentence beside it that a person deleted, rejected or replaced since. A side is
 * asked about alone, as a text of its own in the place of its row. */
export function barredNeighbours(
  db: DatabaseSyncLike,
  tenantId: string,
  checks: readonly ForgottenCheck[],
): boolean[] {
  const sides = checks.flatMap((check, at) =>
    (besideParts(check.row.leadIn) ?? []).map((content) => {
      const digests = [content, statedText(content)].map(rejectionDigest);
      return { at, digests, check: { ...check, row: { ...check.row, content, leadIn: null } } };
    }),
  );
  const barred = checks.map(() => false);
  if (sides.length === 0) return barred;
  const forgotten = forgottenAmong(
    db,
    tenantId,
    sides.map(({ check }) => check),
  );
  const rejected = rejectedValues(
    db,
    tenantId,
    sides.flatMap(({ digests }) => digests),
  );
  const replaced = holdReplaced(
    db,
    tenantId,
    sides.map(({ check: { row } }) => ({ content: row.content, scope: placeOf(row).scope })),
  );
  sides.forEach(({ at, digests, check: { saidAt } }, i) => {
    const isRejected = digests.some((digest) => {
      const rejectedAt = rejected.get(digest)?.rejectedAt;
      return rejectedAt !== undefined && !saidAfter(saidAt, rejectedAt);
    });
    if (forgotten[i] || isRejected || replaced[i]) barred[at] = true;
  });
  return barred;
}

export function allowedNeighbours(
  db: DatabaseSyncLike,
  entries: readonly MemoryEntry[],
  opts: NeighbourCheckOptions,
): MemoryEntry[] {
  if (!entries.some(({ leadIn }) => besideParts(leadIn))) return [...entries];
  const { tenantId, checks } = captureQuestion(entries, opts);
  const barred = barredNeighbours(db, tenantId, checks());
  return entries.map((entry, i) => (barred[i] ? withoutNeighbours(entry) : entry));
}
