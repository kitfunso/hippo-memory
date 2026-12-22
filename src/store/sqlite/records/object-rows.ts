// The one read of a typed object's hippo.db row.

import type { ObjectKind } from '../../../base/records/object-types.js';
import type { DatabaseSyncLike } from '../../../db/index.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { objectTable, rowSpec, type RowByKind } from '../../rules/object-rows.js';

export function readRow<K extends ObjectKind>(
  db: DatabaseSyncLike,
  kind: K,
  tenantId: string,
  id: number,
): RowByKind[K] | undefined {
  const spec = rowSpec(kind);
  // SAFETY: the SELECT names spec.cols, the columns the kind's row declares.
  return cachedStatement(
    db,
    `SELECT ${spec.cols} FROM ${objectTable(kind)} WHERE id = ? AND tenant_id = ?`,
  ).get(id, tenantId) as RowByKind[K] | undefined;
}
