// The class base rate over closed predictions, and the audit row a read of it leaves.

import { BadRequestError } from '../../../base/errors/api-errors.js';
import { type DatabaseSyncLike } from '../../../db/index.js';
import { assertTenantId } from '../../../base/scope/tenant-id.js';
import { appendAuditEvents } from '../audit/audit.js';
import { CLI_ACTOR } from '../../../base/scope/actor.js';
import type { PredictionBaserate } from '../../../base/ports/store/types.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { isReadOnlyHandle } from '../../../db/connect.js';
import { predictionBaserateOf } from '../../rules/prediction-baserate.js';

/** One closed prediction as the baserate reads it: both values set. */
// SAFETY: every read cast to this row selects all its keys; scripts/checks/check-row-casts.mjs proves it.
interface BaserateRow {
  estimate_value: number;
  actual_value: number;
}

/** Base-rate stats for closed predictions in a class (Lovallo-Kahneman inside-vs-outside view):
 * closure_state='closed' with estimate and actual non-null; closed-unknown and open are
 * excluded. Audit-emit is built in here, not at the 3 call sites, so callers cannot drift. */
export function computePredictionBaserate(
  db: DatabaseSyncLike,
  tenantId: string,
  classTag: string,
  actor: string = CLI_ACTOR,
  /** False skips the predict_baserate audit so that channel only records deliberate baserate calls, not every recall
   *  the planning-fallacy orchestrator inspects. */
  emitAudit: boolean = true,
): PredictionBaserate {
  assertTenantId('computePredictionBaserate', tenantId);
  if (!classTag) throw new BadRequestError('computePredictionBaserate: classTag is required');
  // Ordered by id because the float sums differ with row order, and another store must reach the
  // same figures.
  const rows = cachedStatement(
    db,
    `
    SELECT estimate_value, actual_value
    FROM predictions
    WHERE tenant_id = ?
      AND class_tag = ?
      AND closure_state = 'closed'
      AND estimate_value IS NOT NULL
      AND actual_value IS NOT NULL
    ORDER BY id
  `,
  ).all(tenantId, classTag) as BaserateRow[];

  const baserate = predictionBaserateOf(
    classTag,
    rows.map((r) => ({ estimate: r.estimate_value, actual: r.actual_value })),
  );
  // An empty class is audited too, since an agent probing one is a signal; the recall path passes
  // false and audits its own hint, and a read-only store keeps no row of the read.
  if (emitAudit && !isReadOnlyHandle(db)) {
    auditBaserateRead(db, { tenantId, actor, classTag, nClosed: baserate.nClosed });
  }
  return baserate;
}

/** Who read which class's base rate, and how many closed predictions it held. */
interface BaserateReadOptions {
  readonly tenantId: string;
  readonly actor: string;
  readonly classTag: string;
  readonly nClosed: number;
}

function auditBaserateRead(
  db: DatabaseSyncLike,
  { tenantId, actor, classTag, nClosed }: BaserateReadOptions,
): void {
  appendAuditEvents(db, [
    {
      tenantId,
      actor,
      op: 'predict_baserate',
      targetId: classTag,
      metadata: { class_tag: classTag, n_closed: nClosed },
    },
  ]);
}
